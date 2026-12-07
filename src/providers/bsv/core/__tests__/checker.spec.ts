import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { OperatorFact } from "../../utils/chain/reader"
import { ObservedOutput } from "../../utils/chain/types"
import { scriptForAddress } from "../../utils"
import { PaymentChecker, IDLE_CHECK_MS } from "../checker"
import { settingsFor } from "../settings"
import { account, addressAt, row as baseRow, seed, settledRow as baseSettled, truthfulOperators } from "./helpers"

const NOW = Date.UTC(2026, 11, 3, 12, 0, 0)
const TIP = 1000

// Rows as they would be at NOW, whatever the real clock says.
const base = {
  issued_at: NOW - 1000,
  next_check_at: NOW,
  price_locked_until: NOW + 600_000,
  watch_until: NOW + 7 * 86_400_000,
}
const row = (overrides: Parameters<typeof baseRow>[0] = {}) => baseRow({ ...base, ...overrides })
const settledRow = (overrides: Parameters<typeof baseSettled>[0] = {}) =>
  baseSettled({ ...base, settled_at: NOW - 5000, ...overrides })

const output = (txid: string, vout: number, satoshis: number, height: number | null): ObservedOutput => ({
  txid,
  vout,
  satoshis,
  height,
})

function setup(
  observed: Record<string, ObservedOutput[]>,
  options: { confirmations?: 1 | 2; rate?: number | null; tip?: number | null } = {}
) {
  const store = new MemoryStore()
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const emitted: string[] = []
  const clock = { now: NOW }
  const reader = {
    beginRun: jest.fn(),
    tip: jest.fn(async () =>
      options.tip === null ? undefined : { height: options.tip ?? TIP, provider: "whatsonchain" }
    ),
    // Two operators that tell the truth about what `observed` holds.
    confirmTransactions: jest.fn(
      truthfulOperators(observed, async () => (await reader.tip())?.height ?? TIP)
    ),
    readAddresses: jest.fn(async (watched: { address: string }[]) => {
      const result = new Map()

      for (const item of watched) {
        if (observed[item.address]) {
          result.set(item.address, { outputs: observed[item.address], reportedBy: ["whatsonchain"] })
        }
      }

      return result
    }),
  }
  const rates = {
    getRate: jest.fn(async () => {
      if (options.rate === null) {
        throw new Error("no rate")
      }

      return { price: options.rate ?? 200_000, source: "bananablocks", time: clock.now }
    }),
  }
  const checker = () =>
    new PaymentChecker({
      provider: "bsv_bsv",
      xpubId: account.id,
      store,
      reader: reader as any,
      rates: rates as any,
      settings: settingsFor({ xpub: "x", confirmations: options.confirmations }),
      logger,
      emit: async (_provider, address) => {
        emitted.push(address)
      },
      now: () => clock.now,
    })

  return { store, logger, emitted, clock, reader, rates, checker }
}

const A0 = () => addressAt(0)

describe("PaymentChecker", () => {
  it("records a payment seen in the mempool and tells Medusa", async () => {
    const { store, checker, emitted } = setup({ [A0()]: [output("tx1", 0, 100_000, null)] })

    await seed(store, row({ price_locked_until: NOW + 300_000, next_check_at: NOW }))
    const summary = await checker().run()
    const [updated] = await store.listByKey("payses_1")

    expect(summary).toEqual({ read: 1, changed: 1, emitted: 1 })
    expect(updated.status).toBe("in_progress")
    expect(updated.txid).toBe("tx1")
    expect(updated.observed_seq).toBe(1)
    expect(updated.paid_satoshis).toBe(0)
    expect(emitted).toEqual([A0()])
    expect((await store.listOutputs([A0()]))[0]).toEqual(
      expect.objectContaining({ id: "tx1:0", kind: "counted", satoshis: 100_000, reported_by: "whatsonchain" })
    )
  })

  it("settles when the output has the required confirmations, valued at the quoted rate", async () => {
    // Block 999 with a tip of 1000 is 2 confirmations.
    const { store, checker } = setup({ [A0()]: [output("tx1", 0, 40_000, 999)] })

    await seed(store, row({ price_locked_until: NOW + 300_000 }))
    await checker().run()
    const [updated] = await store.listByKey("payses_1")

    expect(updated.status).toBe("settled")
    expect(updated.confirmations).toBe(2)
    expect(updated.paid_satoshis).toBe(40_000)
    expect(updated.paid_fiat).toBe(40)
    expect(updated.settled_at).toBe(NOW)
    expect(updated.watch_until).toBeGreaterThan(NOW)
  })

  it("keeps a payment in progress below the required confirmations, then settles", async () => {
    const observed: Record<string, ObservedOutput[]> = { [A0()]: [output("tx1", 0, 100_000, 1000)] }
    const { store, checker, clock, reader } = setup(observed)

    await seed(store, row({ price_locked_until: NOW + 300_000 }))
    await checker().run()

    expect((await store.listByKey("payses_1"))[0]).toEqual(
      expect.objectContaining({ status: "in_progress", confirmations: 1 })
    )

    clock.now += 15_000
    // The next block arrives.
    reader.tip.mockResolvedValue({ height: 1001, provider: "whatsonchain" })
    await checker().run()

    expect((await store.listByKey("payses_1"))[0]).toEqual(
      expect.objectContaining({ status: "settled", confirmations: 2, observed_seq: 2 })
    )
    expect((await store.listOutputs([A0()]))[0].block_height).toBe(1000)
  })

  it("fills in the height of an output that was seen in the mempool first", async () => {
    const observed: Record<string, ObservedOutput[]> = { [A0()]: [output("tx1", 0, 100_000, null)] }
    const { store, checker, clock } = setup(observed)

    await seed(store, row())
    await checker().run()
    clock.now += 15_000
    observed[A0()] = [output("tx1", 0, 100_000, 1000)]
    await checker().run()

    expect((await store.listOutputs([A0()]))[0].block_height).toBe(1000)
    expect((await store.listByKey("payses_1"))[0].observed_seq).toBe(2)
  })

  it("settles on one confirmation when one is enough", async () => {
    const { store, checker } = setup({ [A0()]: [output("tx1", 0, 100_000, 1000)] }, { confirmations: 1 })

    await seed(store, row({ price_locked_until: NOW + 300_000 }))
    await checker().run()

    expect((await store.listByKey("payses_1"))[0].status).toBe("settled")
  })

  describe("capture gate", () => {
    beforeEach(() => {
      ;(PaymentChecker as any).waitLogged.clear()
    })

    const answer = (
      operator: "whatsonchain" | "bananablocks" | "bitails",
      txid: string,
      overrides: Partial<OperatorFact["fact"]> = {}
    ): OperatorFact => ({
      operator,
      fact: {
        txid,
        height: 999,
        blockHash: "hash999",
        confirmations: 2,
        vouts: [{ n: 0, satoshis: 100_000, script: scriptForAddress(A0()) }],
        ...overrides,
      },
    })
    const paid = () => ({ [A0()]: [output("tx1", 0, 100_000, 999)] })

    it("asks the reader for the outputs it is about to count, and settles when two operators agree", async () => {
      const { store, checker, reader } = setup(paid())

      await seed(store, row({ price_locked_until: NOW + 300_000 }))
      await checker().run()

      expect(reader.confirmTransactions).toHaveBeenCalledWith(["tx1"])
      expect((await store.listByKey("payses_1"))[0].status).toBe("settled")
    })

    it("does not ask for anything while no output has the confirmations", async () => {
      const { store, checker, reader } = setup({ [A0()]: [output("tx1", 0, 100_000, 1000)] })

      await seed(store, row({ price_locked_until: NOW + 300_000 }))
      await checker().run()

      expect(reader.confirmTransactions).not.toHaveBeenCalled()
    })

    it("leaves the row in progress when only one operator answered, and says so once an hour", async () => {
      const { store, checker, reader, logger, clock } = setup(paid())

      reader.confirmTransactions.mockImplementation(async () => new Map([["tx1", [answer("whatsonchain", "tx1")]]]))
      await seed(store, row({ id: A0(), price_locked_until: NOW + 300_000 }))
      await checker().run()

      let [updated] = await store.listByKey("payses_1")

      expect(updated.status).toBe("in_progress")
      expect(updated.paid_satoshis).toBe(0)
      expect(updated.settled_at).toBeNull()
      expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/waiting for a second data service to confirm/))

      clock.now += 15_000
      await checker().run()
      clock.now += 15_000
      await checker().run()

      expect(logger.warn.mock.calls.filter(([text]) => /second data service/.test(text))).toHaveLength(1)
      ;[updated] = await store.listByKey("payses_1")
      expect(updated.status).toBe("in_progress")

      // An hour later the line is given again.
      clock.now += 3_600_000
      await checker().run()

      expect(logger.warn.mock.calls.filter(([text]) => /second data service/.test(text))).toHaveLength(2)

      // A second operator comes back: the row settles.
      reader.confirmTransactions.mockImplementation(
        async () => new Map([["tx1", [answer("whatsonchain", "tx1"), answer("bitails", "tx1")]]])
      )
      clock.now += 15_000
      await checker().run()

      expect((await store.listByKey("payses_1"))[0].status).toBe("settled")
    })

    it("does not settle when the operators give different heights", async () => {
      const { store, checker, reader } = setup(paid())

      reader.confirmTransactions.mockImplementation(
        async () =>
          new Map([
            ["tx1", [answer("whatsonchain", "tx1", { height: 998, blockHash: "hash998" }), answer("bananablocks", "tx1")]],
          ])
      )
      await seed(store, row({ price_locked_until: NOW + 300_000 }))
      await checker().run()

      expect((await store.listByKey("payses_1"))[0].status).toBe("in_progress")
      expect((await store.listOutputs([A0()]))[0].block_height).toBe(999)
    })

    it("follows a reorg: agreed heights replace the stored one and the row is judged again", async () => {
      // Stored at 999 (2 confirmations), the operators now agree on 1000 (1 confirmation).
      const { store, checker, reader } = setup(paid())

      reader.confirmTransactions.mockImplementation(
        async () =>
          new Map([
            [
              "tx1",
              [
                answer("whatsonchain", "tx1", { height: 1000, blockHash: "hashB", confirmations: 1 }),
                answer("bananablocks", "tx1", { height: 1000, blockHash: "hashB", confirmations: 1 }),
              ],
            ],
          ])
      )
      await seed(store, row({ price_locked_until: NOW + 300_000 }))
      await checker().run()
      const [updated] = await store.listByKey("payses_1")

      expect((await store.listOutputs([A0()]))[0].block_height).toBe(1000)
      expect(updated.status).toBe("in_progress")
      expect(updated.confirmations).toBe(1)
      expect(reader.confirmTransactions).toHaveBeenCalledTimes(1)
    })

    it("does not capture an output two operators place before the address was handed out", async () => {
      const { store, checker, reader, logger } = setup(paid())

      reader.confirmTransactions.mockImplementation(
        async () =>
          new Map([
            [
              "tx1",
              [
                answer("whatsonchain", "tx1", { height: 900, blockHash: "h900", confirmations: 101 }),
                answer("bananablocks", "tx1", { height: 900, blockHash: "h900", confirmations: 101 }),
              ],
            ],
          ])
      )
      await seed(store, row({ issued_height: 950, price_locked_until: NOW + 300_000 }))
      await checker().run()
      const [updated] = await store.listByKey("payses_1")

      expect(updated.status).not.toBe("settled")
      expect((await store.listOutputs([A0()]))[0].kind).toBe("before_issue")
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("older than the address"))
    })

    it("follows a reorg back to the mempool that both operators agree on", async () => {
      const { store, checker, reader } = setup({
        [A0()]: [output("tx1", 0, 100_000, 998), output("tx2", 0, 100_000, 999)],
      })
      const unconfirmed = (operator: "whatsonchain" | "bananablocks") =>
        answer(operator, "tx1", { height: null, blockHash: undefined, confirmations: undefined })

      reader.confirmTransactions.mockImplementation(
        async (txids: string[]) =>
          new Map(
            txids.map((txid) => [
              txid,
              txid === "tx1"
                ? [unconfirmed("whatsonchain"), unconfirmed("bananablocks")]
                : [answer("whatsonchain", txid), answer("bananablocks", txid)],
            ])
          )
      )
      await seed(store, row({ price_locked_until: NOW + 300_000 }))
      await checker().run()
      const outputs = await store.listOutputs([A0()])

      expect(outputs.find((item) => item.txid === "tx1")!.block_height).toBeNull()
      expect((await store.listByKey("payses_1"))[0].status).toBe("settled")
      expect(outputs.find((item) => item.txid === "tx1")!.kind).toBe("late")
    })

    describe("an output the services no longer list", () => {
      // B was recorded as mined at 998 by one source; no service lists it now
      // but the live line's server. C is a later payment every service confirms.
      const listed = (txid: string, satoshis: number, height = 999) =>
        answer("whatsonchain", txid, {
          height,
          blockHash: `hash${height}`,
          confirmations: TIP - height + 1,
          vouts: [{ n: 0, satoshis, script: scriptForAddress(A0()) }],
        })
      const confirmations = (b: OperatorFact[], c: number | undefined) =>
        Object.assign(
          new Map<string, OperatorFact[]>([
            ["txB", b],
            ...(c === undefined
              ? []
              : ([["txC", [listed("txC", c), { ...listed("txC", c), operator: "bananablocks" }]]] as [string, OperatorFact[]][])),
          ]),
          { silent: new Map([["txB", 3]]) }
        )
      const stale = (satoshis = 100_000): OperatorFact => ({ ...listed("txB", satoshis, 998), operator: "electrumr" })

      it("settles on a later payment two services confirm when it covers the amount, and sets the first aside as late", async () => {
        const { store, checker, reader, logger } = setup({
          [A0()]: [output("txB", 0, 100_000, 998), output("txC", 0, 100_000, 999)],
        })

        reader.confirmTransactions.mockImplementation(async (txids: string[]) => {
          const all = confirmations([stale()], 100_000)

          return Object.assign(new Map(txids.map((txid) => [txid, all.get(txid) ?? []])), { silent: all.silent })
        })
        await seed(store, row({ status: "in_progress" }))
        await checker().run()

        const [updated] = await store.listByKey("payses_1")
        const ledger = await store.listOutputs([A0()])

        expect(updated.status).toBe("settled")
        expect(updated.paid_satoshis).toBe(100_000)
        expect(updated.txid).toBe("txC")
        expect(ledger.find((item) => item.txid === "txB")).toEqual(
          expect.objectContaining({ kind: "late", block_height: null })
        )
        expect(ledger.find((item) => item.txid === "txC")).toEqual(
          expect.objectContaining({ kind: "counted", block_height: 999 })
        )
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("(txB:0) on"))
        expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("recorded for manual reconciliation"))
      })

      it("alone, it waits, keeps its height, and the log says the services no longer list it", async () => {
        const { store, checker, reader, logger } = setup({ [A0()]: [output("txB", 0, 100_000, 998)] })

        reader.confirmTransactions.mockImplementation(async () => confirmations([stale()], undefined))
        await seed(store, row({ status: "in_progress" }))
        await checker().run()

        expect((await store.listByKey("payses_1"))[0].status).toBe("in_progress")
        expect((await store.listOutputs([A0()]))[0]).toEqual(
          expect.objectContaining({ kind: "counted", block_height: 998 })
        )
        expect(logger.warn).toHaveBeenCalledWith(
          `Payment on ${A0()} is waiting: the data services no longer list transaction txB (1 still does, two are needed).`
        )
        expect(logger.warn.mock.calls.some(([text]) => /second data service/.test(text))).toBe(false)
      })

      it("with a later payment that is short, it waits and sets nothing aside", async () => {
        const { store, checker, reader } = setup({
          [A0()]: [output("txB", 0, 100_000, 998), output("txC", 0, 50_000, 999)],
        })

        reader.confirmTransactions.mockImplementation(async () => confirmations([stale()], 50_000))
        await seed(store, row({ status: "in_progress" }))
        await checker().run()

        const ledger = await store.listOutputs([A0()])

        expect((await store.listByKey("payses_1"))[0].status).toBe("in_progress")
        expect(ledger.every((item) => item.kind === "counted")).toBe(true)
        expect(ledger.find((item) => item.txid === "txB")!.block_height).toBe(998)
      })

      it("a service that lists it differently blocks the capture, even when the later payment covers the amount", async () => {
        const { store, checker, reader, logger } = setup({
          [A0()]: [output("txB", 0, 100_000, 998), output("txC", 0, 100_000, 999)],
        })

        reader.confirmTransactions.mockImplementation(async () => confirmations([stale(90_000)], 100_000))
        await seed(store, row({ status: "in_progress" }))
        await checker().run()

        const ledger = await store.listOutputs([A0()])

        expect((await store.listByKey("payses_1"))[0].status).toBe("in_progress")
        expect(ledger.every((item) => item.kind === "counted")).toBe(true)
        expect(ledger.find((item) => item.txid === "txB")!.block_height).toBe(998)
        expect(logger.warn).toHaveBeenCalledWith(expect.stringMatching(/waiting for the data services to agree: electrumr does not list txB:0/))
      })
    })

    it("never asks again for the same transaction in one pass", async () => {
      const { store, checker, reader } = setup(paid())

      reader.confirmTransactions.mockImplementation(
        async () =>
          new Map([
            [
              "tx1",
              [
                answer("whatsonchain", "tx1", { height: 998, blockHash: "hashB", confirmations: 3 }),
                answer("bananablocks", "tx1", { height: 998, blockHash: "hashB", confirmations: 3 }),
              ],
            ],
          ])
      )
      await seed(store, row({ price_locked_until: NOW + 300_000 }))
      await checker().run()

      expect(reader.confirmTransactions).toHaveBeenCalledTimes(1)
      expect((await store.listOutputs([A0()]))[0].block_height).toBe(998)
      expect((await store.listByKey("payses_1"))[0].status).toBe("settled")
    })
  })

  it("never counts an output twice and records nothing new on a second read", async () => {
    const { store, checker, clock } = setup({ [A0()]: [output("tx1", 0, 100_000, null)] })

    await seed(store, row({ price_locked_until: NOW + 300_000 }))
    await checker().run()
    clock.now += 15_000
    const second = await checker().run()

    expect(second.changed).toBe(0)
    expect((await store.listByKey("payses_1"))[0].observed_seq).toBe(1)
    expect(await store.listOutputs([A0()])).toHaveLength(1)
  })

  it("re-quotes a payment that first shows up after its quote ended, then judges it", async () => {
    const { store, checker, rates } = setup({ [A0()]: [output("tx1", 0, 100_000, 1000)] }, { rate: 200_000 })

    // The quote ended two minutes ago: 100 at 200,000 is now 50,000 satoshis.
    await seed(store, row({ price_locked_until: NOW - 120_000 }))
    await checker().run()
    const [updated] = await store.listByKey("payses_1")

    expect(rates.getRate).toHaveBeenCalledWith("usd", { fresh: true })
    expect(updated.expected_satoshis).toBe(50_000)
    expect(updated.quote_version).toBe(1)
    expect(updated.price_locked_until).toBeGreaterThan(NOW)
    expect(updated.status).toBe("in_progress")
  })

  it("values a late payment at the fresh rate: sending the old amount is an overpayment", async () => {
    const { store, checker } = setup({ [A0()]: [output("tx1", 0, 100_000, 999)] }, { rate: 200_000 })

    await seed(store, row({ price_locked_until: NOW - 120_000 }))
    await checker().run()
    const [updated] = await store.listByKey("payses_1")

    expect(updated.status).toBe("settled")
    expect(updated.paid_satoshis).toBe(100_000)
    // 100 fiat quoted for 50,000 satoshis: 100,000 satoshis is worth 200.
    expect(updated.paid_fiat).toBe(200)
  })

  it("values a late payment at the fresh rate: the old amount can be a part payment", async () => {
    const { store, checker } = setup({ [A0()]: [output("tx1", 0, 100_000, 999)] }, { rate: 50_000 })

    await seed(store, row({ price_locked_until: NOW - 120_000 }))
    await checker().run()
    const [updated] = await store.listByKey("payses_1")

    // 100 fiat at 50,000 per BSV is 200,000 satoshis expected; 100,000 is half.
    expect(updated.expected_satoshis).toBe(200_000)
    expect(updated.status).toBe("settled")
    expect(updated.paid_fiat).toBe(50)
  })

  it("never settles on a stale quote: with no fresh rate it waits and sends nothing", async () => {
    const { store, checker, emitted } = setup({ [A0()]: [output("tx1", 0, 100_000, 999)] }, { rate: null })

    await seed(store, row({ price_locked_until: NOW - 120_000 }))
    await checker().run()
    const [updated] = await store.listByKey("payses_1")

    expect(updated.requote_pending).toBe(true)
    expect(updated.status).toBe("new")
    expect(updated.observed_seq).toBe(0)
    expect(emitted).toEqual([])
    // The output is in the ledger, so a later run does not lose it.
    expect(await store.listOutputs([A0()])).toHaveLength(1)
  })

  it("does not re-quote a payment seen within a minute of the quote ending", async () => {
    const { store, checker, rates } = setup({ [A0()]: [output("tx1", 0, 100_000, null)] })

    await seed(store, row({ price_locked_until: NOW - 30_000 }))
    await checker().run()

    expect(rates.getRate).not.toHaveBeenCalled()
    expect((await store.listByKey("payses_1"))[0].expected_satoshis).toBe(100_000)
  })

  it("does not count an output that was on chain before the address was handed out", async () => {
    const { store, checker, logger } = setup({ [A0()]: [output("old", 0, 100_000, 500)] })

    await seed(store, row({ issued_height: 900, price_locked_until: NOW + 300_000 }))
    await checker().run()
    const [updated] = await store.listByKey("payses_1")

    expect(updated.status).toBe("new")
    expect((await store.listOutputs([A0()]))[0].kind).toBe("before_issue")
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("older than the address"))
  })

  it("records a payment to a settled address as late and leaves the row alone", async () => {
    const { store, checker, logger } = setup({
      [A0()]: [output("tx1", 0, 100_000, 900), output("tx2", 0, 7_000, null)],
    })

    await seed(store, settledRow({ next_check_at: NOW, watch_until: NOW + 1e9 }))
    await store.claimOutput({
      id: "tx1:0",
      txid: "tx1",
      vout: 0,
      address: A0(),
      satoshis: 100_000,
      block_height: 900,
      first_seen_at: NOW - 1000,
      reported_by: "whatsonchain",
      kind: "counted",
    })
    await checker().run()
    const outputs = await store.listOutputs([A0()])

    expect(outputs.find((item) => item.id === "tx2:0")!.kind).toBe("late")
    expect((await store.listByKey("payses_1"))[0].paid_satoshis).toBe(100_000)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("after it was settled or canceled"))
  })

  it("records a payment to a canceled address as late", async () => {
    const { store, checker } = setup({ [A0()]: [output("tx1", 0, 100_000, null)] })

    await seed(store, row({ status: "canceled", canceled_at: NOW - 1000 }))
    await checker().run()

    expect((await store.listOutputs([A0()]))[0].kind).toBe("late")
    expect((await store.listByKey("payses_1"))[0].status).toBe("canceled")
  })

  it("never counts an output that is already recorded for another address", async () => {
    const { store, checker, logger } = setup({ [A0()]: [output("tx1", 0, 100_000, null)] })

    await seed(store, row({ price_locked_until: NOW + 300_000 }))
    await store.claimOutput({
      id: "tx1:0",
      txid: "tx1",
      vout: 0,
      address: addressAt(5),
      satoshis: 100_000,
      block_height: null,
      first_seen_at: NOW - 1000,
      reported_by: "whatsonchain",
      kind: "counted",
    })
    await checker().run()

    expect((await store.listByKey("payses_1"))[0].status).toBe("new")
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("already recorded for"))
  })

  it("reads active rows at every run and idle rows every 10 minutes", async () => {
    const { store, checker } = setup({ [A0()]: [], [addressAt(1)]: [] })

    await seed(
      store,
      row({ price_locked_until: NOW + 300_000 }),
      row({
        id: addressAt(1),
        derivation_index: 1,
        idempotency_key: "payses_2",
        price_locked_until: NOW - 120_000,
      })
    )
    await checker().run()

    expect((await store.getAddress(A0()))!.next_check_at).toBe(NOW)
    expect((await store.getAddress(addressAt(1)))!.next_check_at).toBe(NOW + IDLE_CHECK_MS)
  })

  it("leaves an address that no service could read due at the next run", async () => {
    const { store, checker } = setup({})

    await seed(store, row({ price_locked_until: NOW + 300_000 }))
    const summary = await checker().run()

    expect(summary.read).toBe(0)
    expect((await store.getAddress(A0()))!.next_check_at).toBe(NOW)
  })

  it("reads only the due rows of its own account, in batches by the reader", async () => {
    const { store, checker, reader } = setup({})

    await seed(
      store,
      row({ next_check_at: NOW - 5 }),
      row({ id: addressAt(1), derivation_index: 1, idempotency_key: "payses_2", next_check_at: NOW + 60_000 }),
      row({ id: addressAt(2), derivation_index: 2, idempotency_key: "payses_3", xpub_id: "other" })
    )
    await checker().run()

    expect(reader.readAddresses.mock.calls[0][0].map((item: any) => item.address)).toEqual([A0()])
  })

  it("announces again at every run for two hours, then hourly, then gives up with one line", async () => {
    const { store, checker, emitted, clock, logger } = setup({})

    await seed(
      store,
      row({
        status: "in_progress",
        observed_seq: 1,
        applied_seq: 0,
        observed_at: NOW,
        last_emitted_at: null,
        next_check_at: NOW + 1e12,
      })
    )

    await checker().run()
    clock.now += 15_000
    await checker().run()
    expect(emitted).toHaveLength(2)

    clock.now = NOW + 3 * 3_600_000
    await checker().run()
    expect(emitted).toHaveLength(3)
    clock.now += 15_000
    await checker().run()
    expect(emitted).toHaveLength(3)
    clock.now += 3_600_000
    await checker().run()
    expect(emitted).toHaveLength(4)

    clock.now = NOW + 4 * 86_400_000
    await store.updateAddress(A0(), { watch_until: NOW + 9e12 })
    await checker().run()
    await checker().run()

    expect(emitted).toHaveLength(4)
    expect(
      logger.error.mock.calls.filter((call) => /3 days/.test(String(call[0])))
    ).toHaveLength(1)
  })

  it("stops announcing an address once Medusa has applied it", async () => {
    const { store, checker, emitted } = setup({})

    await seed(store, row({ observed_seq: 2, applied_seq: 2, next_check_at: NOW + 1e12 }))
    await checker().run()

    expect(emitted).toEqual([])
  })

  it("uses the stored tip when no service answers, and writes the fresh one otherwise", async () => {
    const { store, checker } = setup({ [A0()]: [output("tx1", 0, 100_000, 999)] }, { tip: null })

    await store.setWindow("tip", { value: `${TIP}:${NOW - 60_000}` })
    await seed(store, row({ price_locked_until: NOW + 300_000 }))
    await checker().run()

    expect((await store.listByKey("payses_1"))[0].status).toBe("settled")

    const fresh = setup({}, { tip: 1234 })

    await fresh.checker().run()

    expect((await fresh.store.getWindow("tip"))!.value).toBe(`1234:${NOW}`)
  })

  it("writes the ledger before it announces anything", async () => {
    const { store, checker, emitted } = setup({ [A0()]: [output("tx1", 0, 100_000, null)] })
    const seenAtEmit: number[] = []
    const original = store.listOutputs.bind(store)

    await seed(store, row({ price_locked_until: NOW + 300_000 }))
    const instance = checker()

    ;(instance as any).deps.emit = async (_p: string, address: string) => {
      seenAtEmit.push((await original([address])).length)
      emitted.push(address)
    }
    await instance.run()

    expect(seenAtEmit).toEqual([1])
  })

  describe("a targeted check after a live notice", () => {
    it("reads only the rows it is given, due or not, asks the live line's server first, and records what it finds", async () => {
      const { store, checker, reader, emitted } = setup({ [A0()]: [output("tx1", 0, 100_000, null)] })

      await seed(
        store,
        // Not due for ten minutes: nudged rows are read at once whatever their time.
        row({ next_check_at: NOW + 600_000 }),
        row({ id: addressAt(1), derivation_index: 1, idempotency_key: "payses_2", next_check_at: NOW - 5 })
      )

      const summary = await checker().run({ only: [A0()] })

      expect(reader.readAddresses).toHaveBeenCalledTimes(1)
      expect(reader.readAddresses.mock.calls[0][0].map((item: any) => item.address)).toEqual([A0()])
      expect(reader.readAddresses.mock.calls[0][1]).toEqual({ electrumFirst: true })
      expect(summary.read).toBe(1)
      expect((await store.getAddress(A0()))!.status).toBe("in_progress")
      expect(emitted).toEqual([A0()])
      // The other row, due, was not read by this pass.
      expect((await store.getAddress(addressAt(1)))!.last_checked_at).toBeNull()
    })

    it("the sweep never asks for the live line's server first", async () => {
      const { store, checker, reader } = setup({})

      await seed(store, row())
      await checker().run()

      expect(reader.readAddresses.mock.calls[0][1]).toEqual({})
    })

    it("uses the tip it was given for this run only: it is not stored and the network tip is not read", async () => {
      const { store, checker, reader } = setup({ [A0()]: [output("tx1", 0, 100_000, 999)] }, { confirmations: 2 })

      await store.setWindow("tip", { value: `990:${NOW - 5000}` })
      await seed(store, row({ status: "in_progress" }))
      // One confirmation at a tip of 999: the row is not settled, so the capture check does not run.
      await checker().run({ only: [A0()], tip: 999 })

      expect(reader.tip).not.toHaveBeenCalled()
      // New addresses take their height from the stored tip, which only the data services write.
      expect((await store.getWindow("tip"))!.value).toBe(`990:${NOW - 5000}`)
      expect((await store.getAddress(A0()))!.confirmations).toBe(1)
    })

    it("settles through the same capture gate as the sweep", async () => {
      const { store, checker, reader } = setup({ [A0()]: [output("tx1", 0, 100_000, 999)] })

      await seed(store, row({ status: "in_progress" }))
      await checker().run({ only: [A0()], tip: 1000 })

      expect(reader.confirmTransactions).toHaveBeenCalled()
      expect((await store.getAddress(A0()))!.status).toBe("settled")

      // One operator only: the gate holds the row in progress, as in a sweep.
      const one = setup({ [A0()]: [output("tx1", 0, 100_000, 999)] })

      one.reader.confirmTransactions.mockImplementation(async (txids: string[]) =>
        new Map(txids.map((txid) => [txid, []]))
      )
      await seed(one.store, row({ status: "in_progress" }))
      await one.checker().run({ only: [A0()], tip: 1000 })
      expect((await one.store.getAddress(A0()))!.status).toBe("in_progress")
    })

    it("leaves rows of another account, unknown rows and rows no longer watched alone", async () => {
      const { store, checker, reader } = setup({})

      await seed(
        store,
        row({ id: addressAt(1), derivation_index: 1, idempotency_key: "k1", xpub_id: "other" }),
        row({ id: addressAt(2), derivation_index: 2, idempotency_key: "k2", watch_until: NOW - 1 })
      )

      const summary = await checker().run({ only: [addressAt(1), addressAt(2), "unknown"] })

      expect(reader.readAddresses).not.toHaveBeenCalled()
      expect(summary.read).toBe(0)
    })

    it("a row the services could not read stays first in line", async () => {
      const { store, checker } = setup({})

      await seed(store, row({ next_check_at: 0 }))
      await checker().run({ only: [A0()] })

      expect((await store.getAddress(A0()))!.next_check_at).toBe(0)
    })

    it("a notice with nothing behind it writes no output and announces nothing", async () => {
      const { store, checker, emitted } = setup({ [A0()]: [] })

      await seed(store, row({ next_check_at: 0 }))
      await checker().run({ only: [A0()] })

      const after = (await store.getAddress(A0()))!

      expect(await store.listOutputs([A0()])).toHaveLength(0)
      expect(after.observed_seq).toBe(0)
      expect(emitted).toEqual([])
      // Back on the normal pace for a new row.
      expect(after.next_check_at).toBe(NOW)
    })
  })
})
