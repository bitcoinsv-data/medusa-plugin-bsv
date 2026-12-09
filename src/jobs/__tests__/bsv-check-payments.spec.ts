import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { MemoryStore } from "../../modules/bsv-payment/__tests__/memory-store"
import { XPUB } from "../../providers/bsv/core/__tests__/helpers"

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

const containerWith = (modules: unknown) => {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const eventBus = { emit: jest.fn() }
  const registry: Record<string, unknown> = {
    [ContainerRegistrationKeys.CONFIG_MODULE]: { modules },
    [ContainerRegistrationKeys.LOGGER]: logger,
    [Modules.EVENT_BUS]: eventBus,
    [Modules.PAYMENT]: { options: { webhook_delay: 1, webhook_retries: 2 } },
  }

  return {
    container: { resolve: (key: string) => registry[key] } as any,
    logger,
    eventBus,
  }
}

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

  it("does nothing when the store has no BSV provider", async () => {
    const { container } = containerWith([])

    await bsvCheckPayments(container)

    expect(PaymentChecker).not.toHaveBeenCalled()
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
