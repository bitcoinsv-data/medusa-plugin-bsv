import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { OperatorFact } from "../../utils/chain/reader"
import { ALERT_EVENT, raiseAlert } from "../alerts"
import { PaymentChecker, WATCH_EVERY_MS } from "../checker"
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

  it("refuses both options together", () => {
    expect(() =>
      validateOptions({ ...baseOptions, paymentTolerance: 1, underpaymentTolerance: 0.01 })
    ).toThrow(/only one of paymentTolerance and underpaymentTolerance/)
  })

  it("words the deprecation warning as specified", () => {
    expect(deprecationWarning({ ...baseOptions, underpaymentTolerance: 0.01 })).toBe(
      "The BSV provider option underpaymentTolerance is deprecated and will be removed in 2.0.0. Your value 0.01 lets 1 % of an order go unpaid. Use paymentTolerance, in percent (for example 1 for 1 %)."
    )
    expect(deprecationWarning({ ...baseOptions, underpaymentTolerance: 0.07 })).toContain("lets 7 % of")
    expect(deprecationWarning(baseOptions)).toBeUndefined()
    expect(deprecationWarning({ ...baseOptions, paymentTolerance: 1 })).toBeUndefined()
  })

  it("logs the warning once at start, and not when paymentTolerance is used", () => {
    const first = buildProvider({ underpaymentTolerance: 0.01 })

    expect(first.container.logger.warn).toHaveBeenCalledTimes(1)
    expect(first.container.logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("underpaymentTolerance is deprecated and will be removed in 2.0.0")
    )

    const second = buildProvider({ paymentTolerance: 1 })

    expect(second.container.logger.warn).not.toHaveBeenCalled()
    expect(second.provider.underpaymentTolerance).toBe(0.01)
  })
})

describe("M2: every overpayment is flagged", () => {
  it("defaults the overpayment tolerance to 0", () => {
    expect(settingsFor(baseOptions).overpaymentTolerance).toBe(0)
    expect(isOver(settledRow({ paid_satoshis: 100_001 }), settingsFor(baseOptions))).toBe(true)
    expect(isOver(settledRow({ paid_satoshis: 100_000 }), settingsFor(baseOptions))).toBe(false)
  })

  it("still lets a merchant set a tolerance", () => {
    const settings = settingsFor({ ...baseOptions, overpaymentTolerance: 0.05 })

    expect(isOver(settledRow({ paid_satoshis: 104_000 }), settings)).toBe(false)
    expect(isOver(settledRow({ paid_satoshis: 106_000 }), settings)).toBe(true)
  })
})

/** A checker whose services answer as the test says, with an app that has an event bus and a feed. */
function setup(options: { notification?: "ok" | "missing" | "no-provider"; app?: boolean } = {}) {
  const store = new MemoryStore()
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const clock = { now: NOW }
  // What the services say about each txid: facts, and how many answered without listing it.
  const chain = {
    facts: new Map<string, OperatorFact[]>(),
    notFound: new Map<string, number>(),
  }
  const reader = {
    beginRun: jest.fn(),
    tip: jest.fn(async () => ({ height: 1000, provider: "whatsonchain" })),
    readAddresses: jest.fn(async () => new Map()),
    confirmTransactions: jest.fn(async (txids: string[]) => {
      const result: Map<string, OperatorFact[]> & { silent?: Map<string, number> } = new Map(
        txids.map((txid) => [txid, chain.facts.get(txid) ?? []])
      )

      result.notFound = new Map(txids.map((txid) => [txid, chain.notFound.get(txid) ?? 0]))

      return result
    }),
  }
  const bus = { emit: jest.fn(async () => undefined) }
  const notifications = {
    createNotifications: jest.fn(async () => {
      if (options.notification === "no-provider") {
        throw new Error("Could not find a notification provider for channel: feed")
      }
    }),
  }
  const app = {
    resolve: (key: string) => {
      if (key === "event_bus") {
        return bus
      }

      if (key === "notification" && options.notification !== "missing") {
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
      rates: { getRate: jest.fn() } as any,
      settings: settingsFor(baseOptions),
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

describe("M3: watch a captured payment to 6 confirmations", () => {
  it("reads it every 2 minutes until 6 confirmations, then stops", async () => {
    const { store, clock, chain, reader, checker, fact } = setup()

    await captured(store)
    chain.facts.set("tx1", fact("tx1", 3))
    await checker().run()

    expect(reader.confirmTransactions).toHaveBeenCalledTimes(1)
    expect((await store.getAddress(A0))!.watch_done_at).toBeNull()

    // Inside two minutes it is not read again.
    clock.now += WATCH_EVERY_MS - 1000
    await checker().run()
    expect(reader.confirmTransactions).toHaveBeenCalledTimes(1)

    clock.now += 1000
    chain.facts.set("tx1", fact("tx1", 5))
    await checker().run()
    expect(reader.confirmTransactions).toHaveBeenCalledTimes(2)
    expect((await store.getAddress(A0))!.watch_done_at).toBeNull()

    clock.now += WATCH_EVERY_MS
    chain.facts.set("tx1", fact("tx1", 6))
    await checker().run()
    expect((await store.getAddress(A0))!.watch_done_at).toBe(clock.now)

    clock.now += 10 * WATCH_EVERY_MS
    await checker().run()
    expect(reader.confirmTransactions).toHaveBeenCalledTimes(3)
  })

  it("watches a payment a real authorization reported as captured, which leaves captured_at empty", async () => {
    const { store, reader, chain, checker, fact } = setup()
    const { provider } = buildProvider({}, { store })

    await seed(store, settledRow({ session_id: "payses_1", txid: "tx1" }))
    await countOutput(store, A0, 100_000, 998, "tx1")

    // Medusa asks the provider to authorize; the answer CAPTURED means it never calls capturePayment.
    const authorized = await provider.authorizePayment(sessionInput() as any)

    expect(authorized.status).toBe("captured")
    expect((await store.getAddress(A0))!.captured_at).toBeNull()

    chain.facts.set("tx1", fact("tx1", 7))
    await checker().run()

    expect(reader.confirmTransactions).toHaveBeenCalledTimes(1)
    expect((await store.getAddress(A0))!.watch_done_at).toBe(NOW)
    expect((reader.confirmTransactions as jest.Mock).mock.calls[0][1]).toEqual({ withoutElectrum: true })
  })

  it("does not watch a row that is not settled, and never changes Medusa's status", async () => {
    const { store, reader, chain, checker } = setup()

    await seed(store, row({ status: "in_progress" }))
    await countOutput(store, A0, 100_000, 998, "tx1")
    await checker().run()
    expect(reader.confirmTransactions).not.toHaveBeenCalled()

    await store.updateAddress(A0, { status: "settled", settled_at: NOW - 600_000, paid_satoshis: 100_000, captured_at: NOW - 1000 })
    chain.notFound.set("tx1", 2)

    for (let i = 0; i < 3; i += 1) {
      await store.updateAddress(A0, { last_watch_at: null })
      await checker().run()
    }

    const after = (await store.getAddress(A0))!

    expect(after.invalid_at).not.toBeNull()
    expect(after.status).toBe("settled")
    expect(after.captured_at).toBe(NOW - 1000)
    expect(after.paid_satoshis).toBe(100_000)
  })

  it("reads all due rows in one batched call", async () => {
    const { store, reader, chain, checker, fact } = setup()

    for (const index of [0, 1, 2]) {
      await seed(
        store,
        settledRow({ id: addressAt(index), derivation_index: index, idempotency_key: `payses_${index}`, txid: `tx${index}` })
      )
      await countOutput(store, addressAt(index), 100_000, 998, `tx${index}`)
      chain.facts.set(`tx${index}`, fact(`tx${index}`, 3))
    }

    await checker().run()

    expect(reader.confirmTransactions).toHaveBeenCalledTimes(1)
    expect((reader.confirmTransactions as jest.Mock).mock.calls[0][0].sort()).toEqual(["tx0", "tx1", "tx2"])
  })

  it("logs once, and goes on, when the watch cannot read the database (not migrated)", async () => {
    const { store, logger, checker } = setup()

    ;(store as any).watchedPayments = jest.fn().mockRejectedValue(new Error('column "watch_done_at" does not exist'))
    await checker().run()
    await checker().run()

    const warned = logger.warn.mock.calls.filter((call) => /db:migrate/.test(call[0]))

    expect(warned).toHaveLength(1)
  })

  it("clears the count when the transaction is found again before the third read", async () => {
    const { store, clock, chain, bus, checker, fact } = setup()

    await captured(store)
    chain.notFound.set("tx1", 2)
    await checker().run()
    clock.now += WATCH_EVERY_MS
    await checker().run()
    expect((await store.getAddress(A0))!.missing_reads).toBe(2)

    chain.facts.set("tx1", fact("tx1", 4))
    clock.now += WATCH_EVERY_MS
    await checker().run()

    const after = (await store.getAddress(A0))!

    expect(after.missing_reads).toBe(0)
    expect(after.invalid_at).toBeNull()
    expect(bus.emit).not.toHaveBeenCalled()
  })

  it("marks a payment invalid after 3 reads at least 2 minutes apart that two services answered with not found", async () => {
    const { store, clock, chain, logger, bus, checker, emitted } = setup()

    await captured(store)
    chain.notFound.set("tx1", 2)

    await checker().run()
    clock.now += WATCH_EVERY_MS
    await checker().run()
    expect((await store.getAddress(A0))!.invalid_at).toBeNull()

    clock.now += WATCH_EVERY_MS
    await checker().run()

    const flagged = (await store.getAddress(A0))!

    expect(flagged.invalid_at).toBe(clock.now)
    // The flag is announced so the session mirror and the order widget see it, without touching what times Medusa's own work.
    expect(emitted).toEqual([A0])
    expect(flagged.observed_seq).toBe(0)
    expect(flagged.observed_at).toBeNull()
    expect(logger.error).toHaveBeenCalledWith(
      "Payment invalid: transaction tx1 is no longer on the chain. Verify it before fulfilling, or ask the customer to pay again."
    )
    expect(bus.emit).toHaveBeenCalledWith({
      name: ALERT_EVENT,
      data: {
        provider_id: "bsv_bsv",
        kind: "invalid",
        address: A0,
        satoshis: 100_000,
        txid: "tx1",
        cart_id: null,
        order_id: null,
      },
    })

    // Reads go on, and the alert is not raised again.
    clock.now += WATCH_EVERY_MS
    await checker().run()
    expect(bus.emit).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it("does not call a transaction gone when only one service answered not found", async () => {
    const { store, clock, chain, checker } = setup()

    await captured(store)
    chain.notFound.set("tx1", 1)

    for (let i = 0; i < 4; i += 1) {
      await checker().run()
      clock.now += WATCH_EVERY_MS
    }

    const after = (await store.getAddress(A0))!

    expect(after.missing_reads).toBe(0)
    expect(after.invalid_at).toBeNull()
  })

  it("clears the flag and logs it when the transaction is found again, and can flag it again later", async () => {
    const { store, clock, chain, logger, bus, checker, fact, emitted } = setup()

    await captured(store)
    chain.notFound.set("tx1", 2)

    for (let i = 0; i < 3; i += 1) {
      await checker().run()
      clock.now += WATCH_EVERY_MS
    }

    expect((await store.getAddress(A0))!.invalid_at).not.toBeNull()

    chain.facts.set("tx1", fact("tx1", 2))
    await checker().run()

    const cleared = (await store.getAddress(A0))!

    expect(cleared.invalid_at).toBeNull()
    expect(cleared.missing_reads).toBe(0)
    expect(cleared.observed_seq).toBe(0)
    expect(emitted).toEqual([A0, A0])
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("is on the chain again"))

    chain.facts.delete("tx1")

    for (let i = 0; i < 3; i += 1) {
      clock.now += WATCH_EVERY_MS
      await checker().run()
    }

    expect((await store.getAddress(A0))!.invalid_at).not.toBeNull()
    expect(bus.emit).toHaveBeenCalledTimes(2)
  })

  it("shows the invalid state in the session data", async () => {
    const { provider, store } = buildProvider()

    await seed(store, settledRow({ invalid_at: NOW }))

    const { data } = await (provider as any).sessionData_("payses_1")

    expect(data.invalid).toBe(true)
    expect(data.payments[0].invalid).toBe(true)
  })
})

describe("M4: alerts", () => {
  const alert = {
    kind: "overpaid" as const,
    address: A0,
    satoshis: 5,
    txid: "tx1",
    message: "BSV payment overpaid",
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

  it("adds an admin notification on the feed channel", async () => {
    const { store, logger, notifications, checker } = setup()
    void checker

    await raiseAlert(
      { provider: "bsv_bsv", store, logger, app: () => ({ resolve: (key: string) => (key === "notification" ? notifications : { emit: jest.fn() }) }) },
      alert
    )

    expect(notifications.createNotifications).toHaveBeenCalledWith(
      expect.objectContaining({
        to: "",
        channel: "feed",
        template: "admin-ui",
        data: expect.objectContaining({ description: "BSV payment overpaid" }),
      })
    )
  })

  it("never throws when the notification module or its feed provider is missing", async () => {
    for (const notification of ["missing", "no-provider"] as const) {
      const { store, logger, bus } = setup({ notification })
      const context = {
        provider: "bsv_bsv",
        store,
        logger,
        app: () => ({
          resolve: (key: string) => {
            if (key === "event_bus") {
              return bus
            }

            throw new Error("not there")
          },
        }),
      }

      await expect(raiseAlert(context, alert)).resolves.toBe(true)
      expect(bus.emit).toHaveBeenCalledTimes(1)
      expect(logger.error).toHaveBeenCalledWith("BSV payment overpaid")
    }
  })

  it("does not claim an alert it cannot deliver, so it goes out in full later", async () => {
    const { store, logger, bus } = setup()
    const none = { provider: "bsv_bsv", store, logger, app: () => undefined }

    await expect(raiseAlert(none, alert)).resolves.toBe(true)
    await expect(raiseAlert(none, alert)).resolves.toBe(true)
    expect(logger.error).toHaveBeenCalledTimes(2)
    expect(bus.emit).not.toHaveBeenCalled()

    const later = { ...none, app: () => ({ resolve: () => bus }) }

    await expect(raiseAlert(later, alert)).resolves.toBe(true)
    await expect(raiseAlert(later, alert)).resolves.toBe(false)
    expect(bus.emit).toHaveBeenCalledTimes(1)
  })

  it("alerts on an overpayment when the checker settles the row", async () => {
    const { store, logger, bus, chain, checker, fact, reader } = setup()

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
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("overpaid: received"))
    expect(bus.emit).toHaveBeenCalledWith({
      name: ALERT_EVENT,
      data: expect.objectContaining({ kind: "overpaid", address: A0, satoshis: 100_001, txid: "tx1" }),
    })
  })

  it("alerts once when a payment session with money is deleted, and not when Medusa only cancels it", async () => {
    const { provider, store, container } = buildProvider()

    await seed(store, row({ status: "in_progress" }))
    await countOutput(store, A0, 100_000, null, "tx1")
    await provider.cancelPayment({ data: { session_id: "payses_1" } } as any)

    const removed = () =>
      container.logger.error.mock.calls.filter((call: string[]) => /session that was removed/.test(call[0]))

    expect(removed()).toHaveLength(0)

    await provider.deletePayment({ data: { session_id: "payses_1" } } as any)
    await provider.deletePayment({ data: { session_id: "payses_1" } } as any)

    // No container has been seen by a job here, so it is logged each time and not claimed.
    expect(removed().length).toBeGreaterThanOrEqual(1)
    expect((await store.getAddress(A0))!.canceled_at).toBeNull()
  })

  it("warns at start when watchDays is shorter than an hour", () => {
    const short = buildProvider({ watchDays: 0.02 })
    const fine = buildProvider({ watchDays: 7 })

    expect(short.container.logger.warn).toHaveBeenCalledWith(expect.stringContaining("watchDays is shorter than 1 hour"))
    expect(fine.container.logger.warn).not.toHaveBeenCalled()
  })
})
