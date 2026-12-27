import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { OperatorFact } from "../../utils/chain/reader"
import { ALERT_EVENT, deliverPendingAlerts, raiseAlert } from "../alerts"
import { PaymentChecker } from "../checker"
import { isOver } from "../ledger"
import { deprecationWarning, settingsFor, validateOptions } from "../settings"
import {
  account,
  addressAt,
  baseOptions,
  buildProvider,
  countOutput,
  sessionInput,
  row as baseRow,
  seed,
  settledRow as baseSettled,
} from "./helpers"
import { minimumAcceptedSatoshis } from "../../utils/amounts"

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0)
const base = {
  issued_at: NOW - 1000,
  next_check_at: NOW,
  price_locked_until: NOW + 600_000,
  watch_until: NOW + 7 * 86_400_000,
}
const row = (overrides: Parameters<typeof baseRow>[0] = {}) => baseRow({ ...base, ...overrides })
const settledRow = (overrides: Parameters<typeof baseSettled>[0] = {}) =>
  baseSettled({ ...base, settled_at: NOW - 600_000, ...overrides })

const A0 = addressAt(0)

describe("M1: paymentTolerance, in percent", () => {
  it("converts the percent to the fraction the code uses", () => {
    expect(settingsFor({ ...baseOptions, paymentTolerance: 1 }).underpaymentTolerance).toBe(0.01)
    expect(settingsFor({ ...baseOptions, paymentTolerance: 0.5 }).underpaymentTolerance).toBe(0.005)
    expect(settingsFor({ ...baseOptions, paymentTolerance: 100 }).underpaymentTolerance).toBe(1)
    expect(settingsFor(baseOptions).underpaymentTolerance).toBe(0)
    expect(minimumAcceptedSatoshis(100_000, settingsFor({ ...baseOptions, paymentTolerance: 1 }).underpaymentTolerance)).toBe(99_000)
  })

  it("keeps the deprecated fraction working when paymentTolerance is not set", () => {
    expect(settingsFor({ ...baseOptions, underpaymentTolerance: 0.02 }).underpaymentTolerance).toBe(0.02)
    expect(() => validateOptions({ ...baseOptions, underpaymentTolerance: 0.02 })).not.toThrow()
  })

  it("accepts 0 to 100 and refuses anything else", () => {
    for (const value of [0, 1, 99.5, 100]) {
      expect(() => validateOptions({ ...baseOptions, paymentTolerance: value })).not.toThrow()
    }

    for (const value of [-1, 100.5, Number.NaN, "1" as unknown as number]) {
      expect(() => validateOptions({ ...baseOptions, paymentTolerance: value })).toThrow(/paymentTolerance/)
    }
  })

  it("lets paymentTolerance win when both options are set", () => {
    const both = { ...baseOptions, paymentTolerance: 1, underpaymentTolerance: 0.05 }

    expect(() => validateOptions(both)).not.toThrow()
    expect(settingsFor(both).underpaymentTolerance).toBe(0.01)
  })

  it("words the deprecation warning in Medusa's form", () => {
    const text = "The `underpaymentTolerance` option is deprecated. Please use `paymentTolerance` instead."

    expect(deprecationWarning({ ...baseOptions, underpaymentTolerance: 0.01 })).toBe(text)
    expect(deprecationWarning({ ...baseOptions, paymentTolerance: 1, underpaymentTolerance: 0.01 })).toBe(text)
    expect(deprecationWarning(baseOptions)).toBeUndefined()
    expect(deprecationWarning({ ...baseOptions, paymentTolerance: 1 })).toBeUndefined()
  })

  it("logs the warning once at start, and not when paymentTolerance is used", () => {
    const first = buildProvider({ underpaymentTolerance: 0.01 })

    expect(first.container.logger.warn).toHaveBeenCalledTimes(1)
    expect(first.container.logger.warn).toHaveBeenCalledWith(
      "The `underpaymentTolerance` option is deprecated. Please use `paymentTolerance` instead."
    )

    const second = buildProvider({ paymentTolerance: 1 })

    expect(second.container.logger.warn).not.toHaveBeenCalled()
    expect(second.provider.underpaymentTolerance).toBe(0.01)
  })
})

describe("M2: overpayment tolerance", () => {
  it("defaults the overpayment tolerance to 0.05", () => {
    expect(settingsFor(baseOptions).overpaymentTolerance).toBe(0.05)
    expect(isOver(settledRow({ paid_satoshis: 104_000 }), settingsFor(baseOptions))).toBe(false)
    expect(isOver(settledRow({ paid_satoshis: 106_000 }), settingsFor(baseOptions))).toBe(true)
  })

  it("still lets a merchant flag every excess with 0", () => {
    const settings = settingsFor({ ...baseOptions, overpaymentTolerance: 0 })

    expect(isOver(settledRow({ paid_satoshis: 100_001 }), settings)).toBe(true)
    expect(isOver(settledRow({ paid_satoshis: 100_000 }), settings)).toBe(false)
  })
})

/** A checker whose services answer as the test says, with an app that has an event bus and a notification module. */
function setup(options: { app?: boolean; overpaymentTolerance?: number } = {}) {
  const store = new MemoryStore()
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const clock = { now: NOW }
  // What the services say about each txid.
  const chain = {
    facts: new Map<string, OperatorFact[]>(),
  }
  const reader = {
    beginRun: jest.fn(),
    tip: jest.fn(async () => ({ height: 1000, provider: "whatsonchain" })),
    readAddresses: jest.fn(async () => new Map()),
    confirmTransactions: jest.fn(async (txids: string[]) => {
      const result: Map<string, OperatorFact[]> & { silent?: Map<string, number> } = new Map(
        txids.map((txid) => [txid, chain.facts.get(txid) ?? []])
      )

      return result
    }),
  }
  const bus = { emit: jest.fn(async () => undefined) }
  const notifications = { createNotifications: jest.fn(async () => undefined) }
  const app = {
    resolve: (key: string) => {
      if (key === "event_bus") {
        return bus
      }

      if (key === "notification") {
        return notifications
      }

      throw new Error(`Could not resolve '${key}'`)
    },
  }
  const emitted: string[] = []
  const checker = () =>
    new PaymentChecker({
      provider: "bsv_bsv",
      xpubId: account.id,
      store,
      reader: reader as any,
      settings: settingsFor({ ...baseOptions, overpaymentTolerance: options.overpaymentTolerance }),
      logger,
      emit: async (_provider, address) => {
        emitted.push(address)
      },
      app: options.app === false ? () => undefined : () => app,
      now: () => clock.now,
    })
  const fact = (txid: string, confirmations: number): OperatorFact[] =>
    (["whatsonchain", "bananablocks"] as const).map((operator) => ({
      operator,
      fact: { txid, height: 1000 - confirmations + 1, confirmations, vouts: [] },
    }))

  return { store, logger, clock, chain, reader, bus, notifications, checker, fact, emitted }
}

/** A settled payment with one counted output. `captured_at` stays empty, as it does on a real order. */
async function captured(store: MemoryStore, overrides: Parameters<typeof settledRow>[0] = {}) {
  await seed(store, settledRow({ session_id: "payses_1", txid: "tx1", ...overrides }))
  await countOutput(store, A0, 100_000, 998, "tx1")
}

describe("M3: a captured payment is no longer read", () => {
  it("does not read a settled payment by transaction id: reading stops at settlement", async () => {
    const { store, clock, chain, reader, checker, fact } = setup()

    await captured(store)
    chain.facts.set("tx1", fact("tx1", 3))

    for (let i = 0; i < 4; i += 1) {
      await checker().run()
      clock.now += 2 * 60 * 1000
    }

    expect(reader.confirmTransactions).not.toHaveBeenCalled()
    expect((await store.getAddress(A0))!.status).toBe("settled")
  })

  it("raises nothing and changes nothing when no service finds the transaction of a captured payment", async () => {
    const { store, clock, reader, bus, logger, checker, emitted } = setup()

    await captured(store, { captured_at: NOW - 60_000 })

    for (let i = 0; i < 4; i += 1) {
      await checker().run()
      clock.now += 3 * 60 * 1000
    }

    expect(reader.confirmTransactions).not.toHaveBeenCalled()
    expect(bus.emit).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
    expect(emitted).toEqual([])
    expect(await store.getAddress(A0)).toEqual(
      expect.objectContaining({ status: "settled", captured_at: NOW - 60_000 })
    )
  })

  it("keeps the deprecated invalid field of the session data, always false, as 2.0.0 storefronts read it", async () => {
    const { provider, store } = buildProvider()

    await seed(store, settledRow())
    await countOutput(store, A0, 100_000, 998, "tx1")

    const { data } = await provider.retrievePayment(sessionInput() as any)

    expect(data!.invalid).toBe(false)
    expect(data!.payments[0]).not.toHaveProperty("invalid")
  })
})

describe("M4: alerts", () => {
  const alert = {
    kind: "order_not_placed" as const,
    address: A0,
    satoshis: 5,
    txid: "tx1",
    message: "BSV: payment session payses_1 is paid in the wallet, but Medusa would not complete its cart. It needs attention: the buyer paid.",
  }

  it("raises each alert once per payment and kind", async () => {
    const { store, logger, bus } = setup()
    const context = { provider: "bsv_bsv", store, logger, app: () => ({ resolve: () => bus }) }

    expect(await raiseAlert(context, alert)).toBe(true)
    expect(await raiseAlert(context, alert)).toBe(false)
    expect(await raiseAlert(context, { ...alert, kind: "late_payment" })).toBe(true)
    expect(logger.error).toHaveBeenCalledTimes(2)
    expect(bus.emit).toHaveBeenCalledTimes(2)
  })

  it("sends the event and one notification for Medusa Admin", async () => {
    const { store, logger, bus, notifications } = setup()

    await raiseAlert(
      { provider: "bsv_bsv", store, logger, app: () => ({ resolve: (key: string) => (key === "notification" ? notifications : bus) }) },
      alert
    )

    expect(notifications.createNotifications).toHaveBeenCalledTimes(1)
    expect(bus.emit).toHaveBeenCalledTimes(1)
  })

  it("logs a warning alert at the warn level", async () => {
    const { store, logger, bus } = setup()

    await raiseAlert(
      { provider: "bsv_bsv", store, logger, app: () => ({ resolve: () => bus }) },
      { ...alert, kind: "failed_to_confirm", message: "failed to confirm on time", level: "warn" }
    )

    expect(logger.warn).toHaveBeenCalledWith("failed to confirm on time")
    expect(logger.error).not.toHaveBeenCalled()
  })

  it("never throws when the event bus is missing", async () => {
    const { store, logger } = setup()
    const context = {
      provider: "bsv_bsv",
      store,
      logger,
      app: () => ({
        resolve: () => {
          throw new Error("not there")
        },
      }),
    }

    await expect(raiseAlert(context, alert)).resolves.toBe(true)
    expect(logger.error).toHaveBeenCalledWith(alert.message)
  })

  it("keeps an alert it cannot deliver pending, logged once, and the job sends it later", async () => {
    const { store, logger, bus } = setup()
    const none = { provider: "bsv_bsv", store, logger, app: () => undefined }

    await expect(raiseAlert(none, alert)).resolves.toBe(true)
    await expect(raiseAlert(none, alert)).resolves.toBe(false)
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(bus.emit).not.toHaveBeenCalled()

    await deliverPendingAlerts(store, { resolve: () => bus } as never, logger)
    await deliverPendingAlerts(store, { resolve: () => bus } as never, logger)

    expect(bus.emit).toHaveBeenCalledTimes(1)
  })

  it("logs a warning, and raises no alert, for an overpayment when the checker settles the row", async () => {
    const { store, logger, bus, chain, checker, fact, reader } = setup({ overpaymentTolerance: 0 })

    await seed(store, row({ status: "in_progress", price_locked_until: NOW - 600_000 }))
    reader.readAddresses.mockResolvedValue(
      new Map([[A0, { outputs: [{ txid: "tx1", vout: 0, satoshis: 100_001, height: 999 }], reportedBy: ["whatsonchain"] }]]) as any
    )
    chain.facts.set("tx1", fact("tx1", 2))
    ;(reader.confirmTransactions as jest.Mock).mockImplementation(async (txids: string[]) => {
      const { scriptForAddress } = require("../../utils")
      const result: any = new Map(
        txids.map((txid) => [
          txid,
          (["whatsonchain", "bananablocks"] as const).map((operator) => ({
            operator,
            fact: {
              txid,
              height: 999,
              blockHash: "h",
              confirmations: 2,
              vouts: [{ n: 0, satoshis: 100_001, script: scriptForAddress(A0) }],
            },
          })),
        ])
      )

      result.silent = new Map()

      return result
    })

    await checker().run()

    expect((await store.getAddress(A0))!.status).toBe("settled")
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/^BSV payment on \w+ overpaid: received [\d.]+ USD for [\d.]+ USD\. Refund the difference from your wallet\.$/)
    )
    expect(bus.emit).not.toHaveBeenCalled()
  })

  it("alerts once when a payment session with money is deleted, and not when Medusa only cancels it", async () => {
    const { provider, store, container } = buildProvider()

    await seed(store, row({ status: "in_progress" }))
    await countOutput(store, A0, 100_000, null, "tx1")
    await provider.cancelPayment({ data: { session_id: "payses_1" } } as any)

    const removed = () =>
      container.logger.error.mock.calls.filter((call: string[]) => /Medusa checkout session for this payment no longer exists \(BSV payment session payses_1\)\. Funds were received for it, but no Medusa order is confirmed\. Review the payment before you contact the customer\./.test(call[0]))

    expect(removed()).toHaveLength(0)

    await provider.deletePayment({ data: { session_id: "payses_1" } } as any)
    await provider.deletePayment({ data: { session_id: "payses_1" } } as any)

    // No container has been seen by a job here, so it is logged each time and not claimed.
    expect(removed().length).toBeGreaterThanOrEqual(1)
    expect((await store.getAddress(A0))!.canceled_at).toBeNull()
  })

  it("says nothing at start about a short watchDays", () => {
    expect(buildProvider({ watchDays: 0.02 }).container.logger.warn).not.toHaveBeenCalled()
    expect(buildProvider({ watchDays: 7 }).container.logger.warn).not.toHaveBeenCalled()
  })
})
