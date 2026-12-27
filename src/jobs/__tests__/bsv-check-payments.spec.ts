import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { MemoryStore } from "../../modules/bsv-payment/__tests__/memory-store"
import { addressAt, OTHER_XPUB, row, XPUB } from "../../providers/bsv/core/__tests__/helpers"
import { deriveAddress, parseXpub } from "../../providers/bsv/utils/xpub"

const mockStore: { current?: MemoryStore } = {}

jest.mock("../../providers/bsv/core/runtime", () => ({
  bindContainer: jest.fn(),
  sharedStore: () => mockStore.current,
}))

jest.mock("../../providers/bsv/core/checker", () => ({
  PaymentChecker: jest.fn().mockImplementation(() => ({
    run: jest.fn().mockResolvedValue({ read: 0, changed: 0, emitted: 0 }),
  })),
}))

jest.mock("../../providers/bsv/core/live", () => ({
  ensureListener: jest.fn().mockResolvedValue(undefined),
}))

import { PaymentChecker } from "../../providers/bsv/core/checker"
import { ensureListener } from "../../providers/bsv/core/live"
import bsvCheckPayments, { bsvProviders, config } from "../bsv-check-payments"

const containerWith = (
  modules: unknown,
  payment: {
    listed?: (string | { id: string; is_enabled: boolean })[]
    sessions?: { id: string; provider_id: string }[]
  } = {}
) => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const eventBus = { emit: jest.fn() }
  const paymentModule = {
    options: { webhook_delay: 1, webhook_retries: 2 },
    // Medusa keeps a provider taken out of the configuration, with is_enabled false.
    listPaymentProviders: jest.fn(async (filters: { is_enabled?: boolean } = {}) =>
      (payment.listed ?? [])
        .map((item) => (typeof item === "string" ? { id: item, is_enabled: true } : item))
        .filter((item) => filters.is_enabled === undefined || item.is_enabled === filters.is_enabled)
    ),
    listPaymentSessions: jest.fn(async (filters: { id: string }) =>
      (payment.sessions ?? []).filter((session) => session.id === filters.id)
    ),
  }
  const registry: Record<string, unknown> = {
    [ContainerRegistrationKeys.CONFIG_MODULE]: { modules },
    [ContainerRegistrationKeys.LOGGER]: logger,
    [Modules.EVENT_BUS]: eventBus,
    [Modules.PAYMENT]: paymentModule,
  }

  return {
    container: { resolve: (key: string) => registry[key] } as any,
    logger,
    eventBus,
    paymentModule,
  }
}

/** A third key, a child of the first: another account on the live network. */
const THIRD_XPUB =
  "xpub6FHa3pjLCk84NdrhviETPPFMg3w1d1t71WLZ271zk58J2PinjjKJZNYSSEAin6qqcnU9fzDM4G1V26PGiwndJqPy56bNVPQ7r6EhFJA8wqc"
const OLD = parseXpub(OTHER_XPUB).id
const PLUGIN = "@bitcoinsv-data/medusa-plugin-bsv/providers/bsv"
const depsOf = (hookName: string) =>
  (PaymentChecker as unknown as jest.Mock).mock.calls.map((call) => call[0]).find((deps) => deps.provider === hookName)
const oldRow = (overrides: Parameters<typeof row>[0] = {}) =>
  row({ xpub_id: OLD, idempotency_key: "payses_old", status: "in_progress", ...overrides })

const paymentModule = (providers: unknown[]) => [
  { resolve: "@medusajs/medusa/payment", options: { providers } },
]

describe("bsv-check-payments job", () => {
  beforeEach(() => {
    mockStore.current = new MemoryStore()
    ;(PaymentChecker as unknown as jest.Mock).mockClear()
    ;(ensureListener as jest.Mock).mockReset().mockResolvedValue(undefined)
  })

  it("runs every 15 seconds, on an interval and not a cron", () => {
    expect(config).toEqual({ name: "bsv-check-payments", schedule: { interval: 15000 } })
  })

  it("finds the BSV providers in the payment module's options", () => {
    const { container } = containerWith(
      paymentModule([
        { resolve: "@bitcoinsv-data/medusa-plugin-bsv/providers/bsv", id: "bsv", options: { xpub: XPUB } },
        { resolve: "@bitcoinsv-data/medusa-plugin-bsv/providers/bsv", id: "second", options: { xpub: XPUB } },
        { resolve: "@medusajs/medusa/payment-stripe", id: "stripe", options: { apiKey: "x" } },
        { resolve: "@bitcoinsv-data/medusa-plugin-bsv/providers/bsv", options: {} },
      ])
    )

    expect(bsvProviders(container).map((provider) => provider.hookName)).toEqual([
      "bsv_bsv",
      "bsv_second",
    ])
  })

  it("also reads a modules object instead of an array", () => {
    const { container } = containerWith({
      payment: paymentModule([
        { resolve: "@bitcoinsv-data/medusa-plugin-bsv/providers/bsv", options: { xpub: XPUB } },
      ])[0],
    })

    expect(bsvProviders(container)).toHaveLength(1)
    expect(bsvProviders(container)[0].hookName).toBe("bsv_bsv")
  })

  it("does nothing when the store has no BSV provider, and says so once", async () => {
    // A provider taken out of the configuration stays listed by Medusa, disabled.
    const { container, logger } = containerWith([], { listed: [{ id: "pp_bsv_old", is_enabled: false }] })

    await bsvCheckPayments(container)
    await bsvCheckPayments(container)

    expect(PaymentChecker).not.toHaveBeenCalled()
    expect(logger.warn.mock.calls).toEqual([["BSV could not start: Plugin not configured yet."]])
  })

  it("does nothing when another process holds the lease", async () => {
    const { container } = containerWith(
      paymentModule([{ resolve: "@bitcoinsv-data/medusa-plugin-bsv/providers/bsv", options: { xpub: XPUB } }])
    )

    await mockStore.current!.acquireLease("someone-else", 60_000, Date.now())
    await bsvCheckPayments(container)

    expect(PaymentChecker).not.toHaveBeenCalled()
  })

  it("runs a check per provider and frees the lease afterwards", async () => {
    const { container } = containerWith(
      paymentModule([{ resolve: "@bitcoinsv-data/medusa-plugin-bsv/providers/bsv", options: { xpub: XPUB } }])
    )

    await bsvCheckPayments(container)

    expect(PaymentChecker).toHaveBeenCalledTimes(1)
    expect(await mockStore.current!.acquireLease("next", 60_000, Date.now())).toBe(true)
  })

  it("announces through the event bus with the delay and retries of the payment module", async () => {
    const { container, eventBus } = containerWith(
      paymentModule([{ resolve: "@bitcoinsv-data/medusa-plugin-bsv/providers/bsv", options: { xpub: XPUB } }])
    )

    await bsvCheckPayments(container)

    const { emit } = (PaymentChecker as unknown as jest.Mock).mock.calls[0][0]

    await emit("bsv_bsv", "1abc")

    expect(eventBus.emit).toHaveBeenCalledWith(
      {
        name: "bsv.payment_observed",
        data: {
          provider: "bsv_bsv",
          payload: { data: { address: "1abc" }, rawData: "", headers: {} },
        },
      },
      { delay: 1, attempts: 2 }
    )
  })

  it("lets one provider fail without stopping the others, and frees the lease", async () => {
    const { container, logger } = containerWith(
      paymentModule([
        { resolve: "x/medusa-plugin-bsv/providers/bsv", id: "bad", options: { xpub: "nope" } },
        { resolve: "x/medusa-plugin-bsv/providers/bsv", id: "good", options: { xpub: XPUB } },
      ])
    )

    await bsvCheckPayments(container)

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("check failed"))
    expect(PaymentChecker).toHaveBeenCalledTimes(1)
    expect(await mockStore.current!.acquireLease("next", 60_000, Date.now())).toBe(true)
  })

  it("skips a provider whose key cannot be read, live line on, and runs the others, with one log line for it", async () => {
    const { container, logger } = containerWith(
      paymentModule([
        { resolve: PLUGIN, id: "bad", options: { xpub: "nope", electrum: {} } },
        { resolve: PLUGIN, id: "good", options: { xpub: XPUB, electrum: {} } },
      ])
    )

    await expect(bsvCheckPayments(container)).resolves.toBeUndefined()

    expect(ensureListener).toHaveBeenCalledTimes(1)
    expect((ensureListener as jest.Mock).mock.calls[0][1].hookName).toBe("bsv_good")
    expect(PaymentChecker).toHaveBeenCalledTimes(1)
    expect(depsOf("bsv_good")).toBeDefined()
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("check failed"))
    expect(await mockStore.current!.acquireLease("next", 60_000, Date.now())).toBe(true)
  })

  it("still gives an earlier key to its provider when another provider's key cannot be read", async () => {
    const { container, logger } = containerWith(
      paymentModule([
        { resolve: PLUGIN, id: "bad", options: { xpub: "nope" } },
        { resolve: PLUGIN, id: "good", options: { xpub: XPUB } },
      ])
    )

    await mockStore.current!.insertAddress(oldRow())
    await mockStore.current!.setWindow(`issuer:${OLD}`, { value: "bsv_bad" })
    await bsvCheckPayments(container)

    // The recorded provider cannot be read: the key goes to the first readable provider of its network.
    expect(depsOf("bsv_good").retiredXpubIds).toEqual([OLD])
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("check failed"))
  })

  it("makes sure the live line is held before it takes the check lease, for each provider with it on", async () => {
    const { container } = containerWith(
      paymentModule([
        { resolve: "x/medusa-plugin-bsv/providers/bsv", id: "live", options: { xpub: XPUB, electrum: {} } },
        { resolve: "x/medusa-plugin-bsv/providers/bsv", id: "off", options: { xpub: XPUB, electrum: false } },
        { resolve: "x/medusa-plugin-bsv/providers/bsv", id: "default", options: { xpub: XPUB } },
      ])
    )
    const order: string[] = []

    ;(ensureListener as jest.Mock).mockImplementation(async () => {
      order.push(`listener:${(await mockStore.current!.getWindow("lease:check")) ? "lease" : "free"}`)
    })

    await bsvCheckPayments(container)

    expect(ensureListener).toHaveBeenCalledTimes(1)
    expect((ensureListener as jest.Mock).mock.calls[0][1].hookName).toBe("bsv_live")
    expect(order).toEqual(["listener:free"])
    expect(PaymentChecker).toHaveBeenCalledTimes(3)
  })

  it("reads the addresses of a key the provider used before, and records the provider of each key", async () => {
    const { container } = containerWith(paymentModule([{ resolve: PLUGIN, options: { xpub: XPUB } }]), {
      sessions: [{ id: "payses_old", provider_id: "pp_bsv_bsv" }],
    })

    await mockStore.current!.insertAddress(oldRow())
    await bsvCheckPayments(container)

    expect(depsOf("bsv_bsv")).toEqual(
      expect.objectContaining({ xpubId: parseXpub(XPUB).id, retiredXpubIds: [OLD] })
    )
    expect((await mockStore.current!.getWindow(`issuer:${parseXpub(XPUB).id}`))!.value).toBe("bsv_bsv")
    expect((await mockStore.current!.getWindow(`issuer:${OLD}`))!.value).toBe("bsv_bsv")
  })

  it("gives an earlier key only to the provider that used it, when two share a network", async () => {
    const { container } = containerWith(
      paymentModule([
        { resolve: PLUGIN, id: "a", options: { xpub: XPUB } },
        { resolve: PLUGIN, id: "b", options: { xpub: THIRD_XPUB } },
      ])
    )

    await mockStore.current!.insertAddress(oldRow())
    await mockStore.current!.setWindow(`issuer:${OLD}`, { value: "bsv_b" })
    await bsvCheckPayments(container)

    expect(depsOf("bsv_a").retiredXpubIds).toEqual([])
    expect(depsOf("bsv_b").retiredXpubIds).toEqual([OLD])
  })

  it("gives a key retired before its provider was recorded to the provider of its payment session", async () => {
    const { container } = containerWith(
      paymentModule([
        { resolve: PLUGIN, id: "a", options: { xpub: XPUB } },
        { resolve: PLUGIN, id: "b", options: { xpub: THIRD_XPUB } },
      ]),
      { sessions: [{ id: "payses_old", provider_id: "pp_bsv_b" }] }
    )

    await mockStore.current!.insertAddress(oldRow())
    await bsvCheckPayments(container)

    expect(depsOf("bsv_b").retiredXpubIds).toEqual([OLD])
    expect(depsOf("bsv_a").retiredXpubIds).toEqual([])
  })

  it("does not give an earlier key to another provider when its payment session cannot be read for a moment", async () => {
    const { container, paymentModule: payment } = containerWith(
      paymentModule([
        { resolve: PLUGIN, id: "a", options: { xpub: XPUB } },
        { resolve: PLUGIN, id: "b", options: { xpub: THIRD_XPUB } },
      ]),
      { sessions: [{ id: "payses_old", provider_id: "pp_bsv_b" }] }
    )

    await mockStore.current!.insertAddress(oldRow())
    payment.listPaymentSessions.mockRejectedValueOnce(new Error("deadlock detected"))
    await bsvCheckPayments(container)

    expect(depsOf("bsv_a").retiredXpubIds).toEqual([])
    expect(await mockStore.current!.getWindow(`issuer:${OLD}`)).toBeUndefined()

    ;(PaymentChecker as unknown as jest.Mock).mockClear()
    await bsvCheckPayments(container)
    expect(depsOf("bsv_b").retiredXpubIds).toEqual([OLD])
    expect(depsOf("bsv_a").retiredXpubIds).toEqual([])
  })

  it("gives a key whose session is gone to the first provider of its network, with no log line, matching by address", async () => {
    const { container, logger } = containerWith(
      paymentModule([
        { resolve: PLUGIN, id: "a", options: { xpub: XPUB } },
        { resolve: PLUGIN, id: "b", options: { xpub: THIRD_XPUB } },
      ])
    )

    await mockStore.current!.insertAddress(oldRow({ id: addressAt(3), idempotency_key: "payses_gone" }))
    await bsvCheckPayments(container)
    await bsvCheckPayments(container)

    expect(depsOf("bsv_a").retiredXpubIds).toEqual([OLD])
    expect(logger.warn.mock.calls.filter(([line]) => /earlier BSV key/.test(String(line)))).toEqual([])
  })

  it("says once when a BSV provider Medusa lists has no options in the plugin", async () => {
    const { container, logger } = containerWith(paymentModule([{ resolve: PLUGIN, options: { xpub: XPUB } }]), {
      listed: ["pp_bsv_bsv", "pp_bsv_shop", "pp_stripe_stripe"],
    })

    await bsvCheckPayments(container)
    await bsvCheckPayments(container)

    expect(
      logger.warn.mock.calls.filter(([line]) => /are missing in BSV plugin/.test(String(line)))
    ).toEqual([
      [
        "Options of payment provider pp_bsv_shop are missing in BSV plugin. Payments will not be checked, leaving them pending after successful payments.",
      ],
    ])
  })

  it("says nothing about a BSV provider Medusa disabled", async () => {
    const { container, logger, paymentModule: payment } = containerWith(
      paymentModule([{ resolve: PLUGIN, id: "shop", options: { xpub: XPUB } }]),
      { listed: [{ id: "pp_bsv_old", is_enabled: false }, "pp_bsv_shop"] }
    )

    await bsvCheckPayments(container)

    expect(payment.listPaymentProviders).toHaveBeenCalledWith({ is_enabled: true })
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it("never reads the addresses of a test key with a provider that now runs on the live network", async () => {
    const { Utils } = require("@bsv/sdk")
    const tpub = Utils.toBase58Check(Utils.fromBase58Check(XPUB, undefined, 4).data as number[], [
      0x04, 0x35, 0x87, 0xcf,
    ])
    const test = parseXpub(tpub)
    const testAddress = deriveAddress(test, 0).address
    const store = mockStore.current!
    const due = jest.spyOn(store, "dueAddresses")
    // The provider went live: same id, the live key in place of the test key.
    const { container } = containerWith(paymentModule([{ resolve: PLUGIN, options: { xpub: XPUB } }]), {
      sessions: [{ id: "payses_test", provider_id: "pp_bsv_bsv" }],
    })

    await store.insertAddress(
      row({ id: testAddress, xpub_id: test.id, idempotency_key: "payses_test", status: "in_progress" })
    )
    await store.setWindow(`issuer:${test.id}`, { value: "bsv_bsv" })
    await bsvCheckPayments(container)

    expect(depsOf("bsv_bsv").retiredXpubIds).toEqual([])
    expect(due.mock.calls.some(([keys]) => JSON.stringify(keys).includes(test.id))).toBe(false)
    expect((await store.getWindow(`issuer:${test.id}`))!.value).toBe("bsv_bsv")

    // With no record of its provider, the session's provider is not used either.
    ;(PaymentChecker as unknown as jest.Mock).mockClear()
    mockStore.current = new MemoryStore()
    await mockStore.current.insertAddress(
      row({ id: testAddress, xpub_id: test.id, idempotency_key: "payses_test", status: "in_progress" })
    )
    await bsvCheckPayments(container)

    expect(depsOf("bsv_bsv").retiredXpubIds).toEqual([])
  })

  it("writes the network of each provider once", async () => {
    const { Utils } = require("@bsv/sdk")
    const tpub = Utils.toBase58Check(Utils.fromBase58Check(XPUB, undefined, 4).data as number[], [
      0x04, 0x35, 0x87, 0xcf,
    ])
    const { container, logger } = containerWith(
      paymentModule([{ resolve: PLUGIN, id: "testnet", options: { xpub: tpub } }])
    )

    await bsvCheckPayments(container)
    await bsvCheckPayments(container)

    expect(logger.info.mock.calls.filter(([line]) => /Network:/.test(String(line)))).toEqual([
      ["pp_bsv_testnet Network: Testnet"],
    ])
  })

  it("goes on with the check when the live line fails to start", async () => {
    const { container, logger } = containerWith(
      paymentModule([{ resolve: "x/medusa-plugin-bsv/providers/bsv", options: { xpub: XPUB, electrum: {} } }])
    )

    ;(ensureListener as jest.Mock).mockRejectedValue(new Error("no route to host"))

    await bsvCheckPayments(container)

    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("no route to host"))
    expect(PaymentChecker).toHaveBeenCalledTimes(1)
    expect(await mockStore.current!.acquireLease("next", 60_000, Date.now())).toBe(true)
  })
})
