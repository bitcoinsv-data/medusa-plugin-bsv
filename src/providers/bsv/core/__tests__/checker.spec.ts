import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { OperatorFact } from "../../utils/chain/reader"
import { ObservedOutput } from "../../utils/chain/types"
import { scriptForAddress } from "../../utils"
import { PaymentChecker, LOW_FREQUENCY_INTERVAL_MS, ORDER_AGE_THRESHOLD_MS } from "../checker"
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
  options: { confirmations?: 0 | 1 | 2; rate?: number | null; tip?: number | null } = {}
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
          result.set(item.address, {
            outputs: observed[item.address],
            reportedBy: ["whatsonchain"],
            complete: true,
          })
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

  describe("with 0 confirmations set", () => {
    it("keeps a full unconfirmed payment in progress, and captures it after 1 confirmation", async () => {
      const observed: Record<string, ObservedOutput[]> = { [A0()]: [output("tx1", 0, 100_000, null)] }
      const { store, checker, clock } = setup(observed, { confirmations: 0 })

      await seed(store, row({ price_locked_until: NOW + 300_000 }))
      await checker().run()

      expect((await store.listByKey("payses_1"))[0].status).toBe("in_progress")

      clock.now += 15_000
      observed[A0()] = [output("tx1", 0, 100_000, 1000)]
      await checker().run()

      expect((await store.listByKey("payses_1"))[0]).toEqual(
        expect.objectContaining({ status: "settled", confirmations: 1 })
      )
    })
  })

  it("writes one line when a payment is first detected, and none on later runs", async () => {
    const { store, checker, clock, logger } = setup({ [A0()]: [output("tx1", 0, 100_000, null)] })

    await seed(store, row({ price_locked_until: NOW + 300_000 }))
    await checker().run()
    clock.now += 15_000
    await checker().run()

    expect(logger.info.mock.calls).toEqual([
      ["BSV payment session payses_1: 0.00100000 BSV payment detected, awaiting confirmations."],
    ])
  })

  describe("read pace", () => {
    it("reads a new row at every run inside its quote, and still at every run 5 s after it while it is under 3 days old", async () => {
      const { store, checker } = setup({ [A0()]: [], [addressAt(1)]: [] })

      await seed(
        store,
        row({ price_locked_until: NOW + 1 }),
        row({ id: addressAt(1), derivation_index: 1, idempotency_key: "payses_2", price_locked_until: NOW - 5000 })
      )
      await checker().run()

      expect((await store.getAddress(A0()))!.next_check_at).toBe(NOW)
      expect((await store.getAddress(addressAt(1)))!.next_check_at).toBe(NOW)
    })

    it("reads a payment being confirmed after its read window ended, and not a canceled row", async () => {
      const { store, checker, reader } = setup({})

      await seed(
        store,
        row({ status: "in_progress", watch_until: NOW - 1 }),
        row({
          id: addressAt(1),
          derivation_index: 1,
          idempotency_key: "payses_2",
          status: "canceled",
          canceled_at: NOW - 1e6,
          watch_until: NOW - 1,
          last_checked_at: NOW,
        })
      )
      await checker().run()

      expect(reader.readAddresses.mock.calls[0][0].map((item: any) => item.address)).toEqual([A0()])
    })
  })

  describe("capture gate", () => {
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

    it("asks the reader for the outputs it is about to count, and settles on its answer", async () => {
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

    it("settles on the answer of one service", async () => {
      const { store, checker, reader } = setup(paid())

      reader.confirmTransactions.mockImplementation(async () => new Map([["tx1", [answer("bitails", "tx1")]]]))
      await seed(store, row({ price_locked_until: NOW + 300_000 }))
      await checker().run()

      expect((await store.listByKey("payses_1"))[0]).toEqual(
        expect.objectContaining({ status: "settled", paid_satoshis: 100_000 })
      )
    })

    it("holds while the answer has fewer confirmations than required, with no waiting line", async () => {
      const { store, checker, reader, logger } = setup(paid())

      reader.confirmTransactions.mockImplementation(
        async () => new Map([["tx1", [answer("whatsonchain", "tx1", { confirmations: 1 })]]])
      )
      await seed(store, row({ status: "in_progress", price_locked_until: NOW + 300_000 }))
      await checker().run()

      expect((await store.listByKey("payses_1"))[0].status).toBe("in_progress")
      expect(logger.warn).not.toHaveBeenCalled()
      expect(logger.error).not.toHaveBeenCalled()
    })

    it("holds when the answer lists the transaction with another amount", async () => {
      const { store, checker, reader } = setup(paid())

      reader.confirmTransactions.mockImplementation(
        async () =>
          new Map([
            [
              "tx1",
              [
                answer("whatsonchain", "tx1", { vouts: [{ n: 0, satoshis: 99_000, script: scriptForAddress(A0()) }] }),
                answer("bananablocks", "tx1"),
              ],
            ],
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
          {}
        )
      const stale = (satoshis = 100_000): OperatorFact => ({ ...listed("txB", satoshis, 998), operator: "electrumr" })

      it("settles on a later payment two services confirm when it covers the amount, and sets the first aside as late", async () => {
        const { store, checker, reader, logger } = setup({
          [A0()]: [output("txB", 0, 100_000, 998), output("txC", 0, 100_000, 999)],
        })

        reader.confirmTransactions.mockImplementation(async (txids: string[]) => {
          const all = confirmations([], 100_000)

          return new Map(txids.map((txid) => [txid, all.get(txid) ?? []]))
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
        // The unconfirmed output is not counted, and raises no alert of its own.
        expect(logger.error).not.toHaveBeenCalled()
        expect(logger.warn).not.toHaveBeenCalled()
      })

      it("alone, it waits and keeps its height, with nothing in the log", async () => {
        const { store, checker, reader, logger } = setup({ [A0()]: [output("txB", 0, 100_000, 998)] })

        reader.confirmTransactions.mockImplementation(async () => confirmations([], undefined))
        await seed(store, row({ status: "in_progress" }))
        await checker().run()

        expect((await store.listByKey("payses_1"))[0].status).toBe("in_progress")
        expect((await store.listOutputs([A0()]))[0]).toEqual(
          expect.objectContaining({ kind: "counted", block_height: 998 })
        )
        expect(logger.warn).not.toHaveBeenCalled()
        expect(logger.error).not.toHaveBeenCalled()
      })

      it("with a later payment that is short, it waits and sets nothing aside", async () => {
        const { store, checker, reader } = setup({
          [A0()]: [output("txB", 0, 100_000, 998), output("txC", 0, 50_000, 999)],
        })

        reader.confirmTransactions.mockImplementation(async () => confirmations([], 50_000))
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
        expect(logger.warn).not.toHaveBeenCalled()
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

  it("judges a payment that first shows up after its quote ended at the quote stored on the address", async () => {
    const { store, checker, rates } = setup({ [A0()]: [output("tx1", 0, 100_000, 1000)] }, { rate: 200_000 })

    // The quote ended two minutes ago. The rate has doubled since, and does not matter.
    await seed(store, row({ price_locked_until: NOW - 120_000 }))
    await checker().run()
    const [updated] = await store.listByKey("payses_1")

    expect(rates.getRate).not.toHaveBeenCalled()
    expect(updated.expected_satoshis).toBe(100_000)
    expect(updated.quote_version).toBe(0)
    expect(updated.price_locked_until).toBe(NOW - 120_000)
    expect(updated.status).toBe("in_progress")
  })

  it("a late payment that covers the quote is paid in full, whatever the rate has done since", async () => {
    const { store, checker } = setup({ [A0()]: [output("tx1", 0, 100_000, 999)] }, { rate: 200_000 })

    await seed(store, row({ price_locked_until: NOW - 120_000 }))
    await checker().run()
    const [updated] = await store.listByKey("payses_1")

    expect(updated.status).toBe("settled")
    expect(updated.paid_satoshis).toBe(100_000)
    expect(updated.paid_fiat).toBe(100)
  })

  it("a late payment above the quote is overpaid at the quoted price, and one below it is a part payment", async () => {
    const over = setup({ [A0()]: [output("tx1", 0, 200_000, 999)] }, { rate: 50_000 })

    await seed(over.store, row({ price_locked_until: NOW - 120_000 }))
    await over.checker().run()
    expect((await over.store.listByKey("payses_1"))[0]).toEqual(
      expect.objectContaining({ status: "settled", paid_satoshis: 200_000, paid_fiat: 200 })
    )

    const part = setup({ [A0()]: [output("tx1", 0, 50_000, 999)] }, { rate: 200_000 })

    await seed(part.store, row({ price_locked_until: NOW - 120_000 }))
    await part.checker().run()
    expect((await part.store.listByKey("payses_1"))[0]).toEqual(
      expect.objectContaining({ status: "settled", paid_satoshis: 50_000, paid_fiat: 50 })
    )
  })

  it("needs no price to judge a late payment, and sets no re-quote wait", async () => {
    const { store, checker, emitted } = setup({ [A0()]: [output("tx1", 0, 100_000, 999)] }, { rate: null })

    await seed(store, row({ price_locked_until: NOW - 120_000 }))
    await checker().run()
    const [updated] = await store.listByKey("payses_1")

    expect(updated.requote_pending).toBe(false)
    expect(updated.status).toBe("settled")
    expect(emitted).toEqual([A0()])
  })

  it("does not ask for a price when a payment is seen within a minute of the quote ending", async () => {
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

  it("records a payment to a settled address as set aside, with no alert and no line", async () => {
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
    expect(logger.error).not.toHaveBeenCalled()
    expect(logger.warn).not.toHaveBeenCalled()
    expect(await store.hasAlert("late_payment:")).toBe(false)
  })

  describe("money on a canceled address", () => {
    const canceled = () =>
      row({ status: "canceled", canceled_at: NOW - 60_000, expected_satoshis: 1_000_000, fiat_amount: 1000 })
    const claim = (store: MemoryStore, txid: string, satoshis: number, kind: "counted" | "late", seenAt: number) =>
      store.claimOutput({
        id: `${txid}:0`,
        txid,
        vout: 0,
        address: A0(),
        satoshis,
        block_height: null,
        first_seen_at: seenAt,
        reported_by: "whatsonchain",
        kind,
      })
    const lateLines = (logger: { error: jest.Mock }) =>
      logger.error.mock.calls.filter(([line]) => /Paid late/.test(String(line)))

    it("raises Paid late once when the late money reaches the amount", async () => {
      const { store, checker, logger, clock } = setup({ [A0()]: [output("txL", 0, 1_000_000, null)] })

      await seed(store, canceled())
      await checker().run()
      clock.now += 15_000
      await checker().run()

      expect(lateLines(logger)).toEqual([
        [
          "BSV payment session payses_1: Paid late, 0.01000000 BSV (txid txL). Review any late or partial payment before deciding whether to fulfill or refund.",
        ],
      ])
    })

    it("raises nothing for late money that stays short", async () => {
      const { store, checker, logger } = setup({ [A0()]: [output("txL", 0, 400_000, null)] })

      await seed(store, canceled())
      await checker().run()

      expect(lateLines(logger)).toEqual([])
      expect(await store.hasAlert("late_payment:")).toBe(false)
    })

    it("counts the money from before the cancel, and keys the alert on the completing output", async () => {
      const { store, checker, logger } = setup({
        [A0()]: [output("txA", 0, 400_000, null), output("txL", 0, 600_000, null)],
      })

      await seed(store, canceled())
      await claim(store, "txA", 400_000, "counted", NOW - 120_000)
      await checker().run()

      expect(lateLines(logger)).toEqual([
        [
          "BSV payment session payses_1: Paid late, 0.01000000 BSV (txid txL). Review any late or partial payment before deciding whether to fulfill or refund.",
        ],
      ])
      expect(await store.hasAlert(`late_payment:${A0()}:txL`)).toBe(true)
    })

    it("keys the alert on the second of two late outputs when that one completes the amount", async () => {
      const { store, checker, logger, clock } = setup({
        [A0()]: [output("txA", 0, 400_000, null), output("txL1", 0, 300_000, null)],
      })

      await seed(store, canceled())
      await claim(store, "txA", 400_000, "counted", NOW - 120_000)
      await checker().run()

      expect(lateLines(logger)).toEqual([])

      clock.now += 15_000
      await claim(store, "txL2", 300_000, "late", clock.now)
      await store.updateAddress(A0(), { next_check_at: clock.now })
      await checker().run()
      clock.now += 15_000
      await checker().run()

      expect(lateLines(logger)).toHaveLength(1)
      expect(await store.hasAlert(`late_payment:${A0()}:txL2`)).toBe(true)
    })

    it("raises Paid late too for a payment counted while the session was being canceled", async () => {
      const { store, checker, logger, clock } = setup({
        [A0()]: [output("txA", 0, 1_000_000, null), output("txL", 0, 5_000, null)],
      })

      await seed(store, canceled())
      await claim(store, "txA", 1_000_000, "counted", NOW - 120_000)
      await checker().run()
      clock.now += 15_000
      await checker().run()

      expect((await store.listOutputs([A0()])).map((output) => output.kind)).toEqual(["late", "late"])
      expect(lateLines(logger)).toHaveLength(1)
      expect(await store.hasAlert(`late_payment:${A0()}:txA`)).toBe(true)
    })
  })

  describe("a full payment that does not confirm in time", () => {
    const LOCK = NOW - 60_000
    const DEADLINE = LOCK + 1440 * 60_000
    const failed = (logger: { warn: jest.Mock }) =>
      logger.warn.mock.calls.filter(([line]) => /failed to confirm on time/.test(String(line)))

    const pending = async (satoshis = 100_000, seenAt = LOCK - 1000) => {
      const made = setup({ [A0()]: [output("tx1", 0, satoshis, null)] })

      await seed(made.store, row({ status: "in_progress", price_locked_until: LOCK, txid: "tx1" }))
      await made.store.claimOutput({
        id: "tx1:0",
        txid: "tx1",
        vout: 0,
        address: A0(),
        satoshis,
        block_height: null,
        first_seen_at: seenAt,
        reported_by: "whatsonchain",
        kind: "counted",
      })

      return made
    }

    it("is flagged once, after the monitoring period, and stays in progress", async () => {
      const { store, checker, logger, clock, emitted } = await pending()

      clock.now = DEADLINE
      await checker().run()
      expect(failed(logger)).toEqual([])

      clock.now = DEADLINE + 60_000
      await checker().run()
      clock.now += 15_000
      await checker().run()

      expect(failed(logger)).toEqual([
        [
          "BSV payment session payses_1 has payments that failed to confirm on time. Verify the payment independently before changing the status or refunding it.",
        ],
      ])
      expect((await store.getAddress(A0()))!.status).toBe("in_progress")
      expect(await store.hasAlert(`failed_to_confirm:${A0()}:`)).toBe(true)
      expect(emitted).toEqual([])
    })

    it("settles when a block comes after all, and the flag goes", async () => {
      const made = await pending()

      made.clock.now = DEADLINE + 60_000
      await made.checker().run()

      // The payment confirms.
      const observed = { [A0()]: [output("tx1", 0, 100_000, 999)] }

      made.reader.readAddresses.mockImplementation(async () =>
        new Map([[A0(), { outputs: observed[A0()], reportedBy: ["whatsonchain"] }]])
      )
      made.reader.confirmTransactions.mockImplementation(truthfulOperators(observed, async () => TIP))
      made.clock.now += 15_000
      await made.checker().run()

      expect((await made.store.getAddress(A0()))!.status).toBe("settled")
      expect(await made.store.hasAlert(`failed_to_confirm:${A0()}:`)).toBe(false)
    })

    it("raises nothing for a short payment past the deadline", async () => {
      const { checker, logger, clock } = await pending(40_000)

      clock.now = DEADLINE + 60_000
      await checker().run()

      expect(failed(logger)).toEqual([])
    })

    it("raises nothing for a payment first seen after the quote ran out", async () => {
      const { checker, logger, clock } = await pending(100_000, LOCK + 1000)

      clock.now = DEADLINE + 60_000
      await checker().run()

      expect(failed(logger)).toEqual([])
    })

    it("raises nothing when part was paid before the quote ran out and the rest after it", async () => {
      const made = setup({ [A0()]: [output("tx1", 0, 40_000, null), output("tx2", 0, 60_000, null)] })

      await seed(made.store, row({ status: "in_progress", price_locked_until: LOCK, txid: "tx1" }))

      for (const [txid, satoshis, seenAt] of [
        ["tx1", 40_000, LOCK - 1000],
        ["tx2", 60_000, LOCK + 1000],
      ] as const) {
        await made.store.claimOutput({
          id: `${txid}:0`,
          txid,
          vout: 0,
          address: A0(),
          satoshis,
          block_height: null,
          first_seen_at: seenAt,
          reported_by: "whatsonchain",
          kind: "counted",
        })
      }

      made.clock.now = DEADLINE + 60_000
      await made.checker().run()
      made.clock.now += 15_000
      await made.checker().run()

      expect((await made.store.getAddress(A0()))!.status).toBe("in_progress")
      expect(failed(made.logger)).toEqual([])
      expect(await made.store.hasAlert(`failed_to_confirm:${A0()}:`)).toBe(false)
    })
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
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("already recorded for"))
    expect(logger.error).not.toHaveBeenCalled()
  })

  it("reads an idle row at every run for 3 days, then once an hour, and at every run in its last hour", async () => {
    const { store, checker } = setup({ [A0()]: [], [addressAt(1)]: [], [addressAt(2)]: [], [addressAt(3)]: [] })
    const old = NOW - ORDER_AGE_THRESHOLD_MS - 1000

    await seed(
      store,
      row({ price_locked_until: NOW + 300_000 }),
      row({
        id: addressAt(1),
        derivation_index: 1,
        idempotency_key: "payses_2",
        price_locked_until: NOW - 120_000,
      }),
      row({
        id: addressAt(2),
        derivation_index: 2,
        idempotency_key: "payses_3",
        issued_at: old,
        price_locked_until: old + 600_000,
        watch_until: NOW + 3 * 86_400_000,
      }),
      row({
        id: addressAt(3),
        derivation_index: 3,
        idempotency_key: "payses_4",
        issued_at: old,
        price_locked_until: old + 600_000,
        watch_until: NOW + 30 * 60_000,
      })
    )
    await checker().run()

    expect(ORDER_AGE_THRESHOLD_MS).toBe(72 * 60 * 60 * 1000)
    expect(LOW_FREQUENCY_INTERVAL_MS).toBe(60 * 60 * 1000)
    expect((await store.getAddress(A0()))!.next_check_at).toBe(NOW)
    expect((await store.getAddress(addressAt(1)))!.next_check_at).toBe(NOW)
    expect((await store.getAddress(addressAt(2)))!.next_check_at).toBe(NOW + LOW_FREQUENCY_INTERVAL_MS)
    expect((await store.getAddress(addressAt(3)))!.next_check_at).toBe(NOW)
  })

  it("reads a settled or canceled row once an hour, also under 3 days old and in its last hour", async () => {
    const { store, checker } = setup({ [A0()]: [], [addressAt(1)]: [], [addressAt(2)]: [] })

    await seed(
      store,
      row({
        status: "settled",
        settled_at: NOW - 60_000,
        paid_satoshis: 100_000,
        paid_fiat: 100,
        price_locked_until: NOW - 120_000,
        txid: "txS",
      }),
      row({
        id: addressAt(1),
        derivation_index: 1,
        idempotency_key: "payses_2",
        status: "canceled",
        canceled_at: NOW - 60_000,
        price_locked_until: NOW - 120_000,
      }),
      row({
        id: addressAt(2),
        derivation_index: 2,
        idempotency_key: "payses_3",
        status: "canceled",
        canceled_at: NOW - 60_000,
        price_locked_until: NOW - 120_000,
        watch_until: NOW + 30 * 60_000,
      })
    )
    await checker().run()

    expect((await store.getAddress(A0()))!.next_check_at).toBe(NOW + LOW_FREQUENCY_INTERVAL_MS)
    expect((await store.getAddress(addressAt(1)))!.next_check_at).toBe(NOW + LOW_FREQUENCY_INTERVAL_MS)
    expect((await store.getAddress(addressAt(2)))!.next_check_at).toBe(NOW + LOW_FREQUENCY_INTERVAL_MS)
    // The settled row keeps what it settled with.
    expect(await store.getAddress(A0())).toEqual(
      expect.objectContaining({ status: "settled", settled_at: NOW - 60_000, paid_satoshis: 100_000, txid: "txS" })
    )
  })

  it("leaves an address that no service could read due at the next run", async () => {
    const { store, checker } = setup({})

    await seed(store, row({ price_locked_until: NOW + 300_000 }))
    const summary = await checker().run()

    expect(summary.read).toBe(0)
    expect((await store.getAddress(A0()))!.next_check_at).toBe(NOW)
  })

  it("reads and settles the rows of an earlier key it is given, and announces them under its own name", async () => {
    const { store, reader, logger } = setup({ [A0()]: [output("tx1", 0, 100_000, 999)] })
    const announced: [string, string][] = []

    await seed(store, row({ xpub_id: "earlier-key", status: "in_progress" }))
    await new PaymentChecker({
      provider: "bsv_shop",
      xpubId: account.id,
      retiredXpubIds: ["earlier-key"],
      store,
      reader: reader as any,
      settings: settingsFor({ xpub: "x" }),
      logger,
      emit: async (provider, address) => {
        announced.push([provider, address])
      },
      now: () => NOW,
    }).run()

    expect((await store.getAddress(A0()))!.status).toBe("settled")
    expect(announced).toEqual([["bsv_shop", A0()]])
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

  it("announces again at every run for two hours, then hourly, then stops after 3 days with no alert", async () => {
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
    expect(logger.error).not.toHaveBeenCalled()
    expect(await store.hasAlert("order_not_placed:")).toBe(false)
  })

  it("stops announcing an address once Medusa has applied it", async () => {
    const { store, checker, emitted } = setup({})

    await seed(store, row({ observed_seq: 2, applied_seq: 2, next_check_at: NOW + 1e12 }))
    await checker().run()

    expect(emitted).toEqual([])
  })

  it("uses the stored tip when no service answers, and writes the fresh one otherwise", async () => {
    const { store, checker } = setup({ [A0()]: [output("tx1", 0, 100_000, 999)] }, { tip: null })

    await store.setWindow(`tip:${account.id}`, { value: `${TIP}:${NOW - 60_000}` })
    await seed(store, row({ price_locked_until: NOW + 300_000 }))
    await checker().run()

    expect((await store.listByKey("payses_1"))[0].status).toBe("settled")

    const fresh = setup({}, { tip: 1234 })

    await fresh.checker().run()

    expect((await fresh.store.getWindow(`tip:${account.id}`))!.value).toBe(`1234:${NOW}`)
  })

  it("keeps the tip of each wallet key apart, so a test key and a live key do not share a height", async () => {
    const live = setup({}, { tip: 905_000 })
    const test = new PaymentChecker({
      provider: "bsv_test",
      xpubId: "other-key",
      store: live.store,
      reader: { ...live.reader, tip: jest.fn(async () => ({ height: 1_650_000, provider: "whatsonchain" })) } as any,
      settings: settingsFor({ xpub: "x" }),
      logger: live.logger,
      emit: async () => undefined,
      now: () => NOW,
    })

    await live.checker().run()
    await test.run()

    expect((await live.store.getWindow(`tip:${account.id}`))!.value).toBe(`905000:${NOW}`)
    expect((await live.store.getWindow("tip:other-key"))!.value).toBe(`1650000:${NOW}`)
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

      await store.setWindow(`tip:${account.id}`, { value: `990:${NOW - 5000}` })
      await seed(store, row({ status: "in_progress" }))
      // One confirmation at a tip of 999: the row is not settled, so the capture check does not run.
      await checker().run({ only: [A0()], tip: 999 })

      expect(reader.tip).not.toHaveBeenCalled()
      // New addresses take their height from the stored tip, which only the data services write.
      expect((await store.getWindow(`tip:${account.id}`))!.value).toBe(`990:${NOW - 5000}`)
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
