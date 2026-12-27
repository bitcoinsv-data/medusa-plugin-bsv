/**
 * Money safety rules that span the provider, the ledger and the check job:
 * what happens to a payment when the session around it is removed, canceled,
 * raced or re-quoted.
 */
import { PaymentActions, PaymentSessionStatus } from "@medusajs/framework/utils"

import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { ObservedOutput } from "../../utils/chain/types"
import { PaymentChecker } from "../checker"
import { scriptForAddress } from "../../utils/xpub"
import { settingsFor } from "../settings"
import {
  account,
  addressAt,
  buildProvider,
  buildRates,
  row,
  seed,
  sessionInput,
  settledRow,
  truthfulOperators,
} from "./helpers"
import { BITAILS, mockFetch, reader as buildChainReader, WOC } from "../../utils/chain/__tests__/helpers"

const TIP = 1000

function checkerFor(
  store: MemoryStore,
  observed: Record<string, ObservedOutput[]>,
  clock: { now: number },
  options: { tip?: () => number; rate?: number; confirmations?: 0 | 1 | 2; unknown?: string[] } = {}
) {
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const emitted: string[] = []
  const rates = {
    getRate: jest.fn(async () => ({
      price: options.rate ?? 100_000,
      source: "bananablocks",
      time: clock.now,
    })),
  }
  const reader = {
    beginRun: jest.fn(),
    tip: jest.fn(async () => ({ height: options.tip ? options.tip() : TIP, provider: "whatsonchain" })),
    confirmTransactions: jest.fn(async (txids: string[]) => {
      const all = await truthfulOperators(observed, async () => (options.tip ? options.tip() : TIP))(txids)

      for (const txid of options.unknown ?? []) {
        if (all.has(txid)) {
          all.set(txid, [])
        }
      }

      return all
    }),
    readAddresses: jest.fn(async (watched: { address: string }[]) => {
      const result = new Map()

      for (const item of watched) {
        result.set(item.address, { outputs: observed[item.address] ?? [], reportedBy: ["whatsonchain"] })
      }

      return result
    }),
  }
  const make = () =>
    new PaymentChecker({
      provider: "bsv_bsv",
      xpubId: account.id,
      store,
      reader: reader as any,
      settings: settingsFor({ xpub: "x", confirmations: options.confirmations }),
      logger,
      emit: async (_p, address) => {
        emitted.push(address)
      },
      now: () => clock.now,
    })

  return { make, logger, emitted, rates, reader }
}

const out = (txid: string, satoshis: number, height: number | null, vout = 0): ObservedOutput => ({
  txid,
  vout,
  satoshis,
  height,
})

describe("money safety", () => {
  it("a session deleted after its payment was seen keeps the payment visible (no silent orphan)", async () => {
    const { provider, store, container } = buildProvider()

    await provider.initiatePayment({
      amount: 100,
      currency_code: "usd",
      data: { session_id: "payses_1" },
      context: { idempotency_key: "payses_1" },
    })

    const A0 = addressAt(0)
    const clock = { now: Date.now() + 1000 }
    const observed: Record<string, ObservedOutput[]> = { [A0]: [out("tx1", 100_000, null)] }
    const job = checkerFor(store, observed, clock)

    await job.make().run()
    expect((await store.getAddress(A0))!.status).toBe("in_progress")

    // The first event bound the address to its session (confirmSession_).
    container.paymentSessionService.list.mockResolvedValue([
      { id: "payses_1", data: { address: A0 } },
    ])
    container.paymentSessionService.update.mockResolvedValue({})
    const first = await provider.getWebhookActionAndData({ data: { address: A0 }, rawData: "", headers: {} })

    expect(first.action).toBe(PaymentActions.PENDING_AUTHORIZATION)

    // The cart is changed before the order exists (for example the order
    // attempt failed on stock): Medusa's refresh deletes the session, and its
    // deletePaymentSession passes only the stored data.
    await provider.deletePayment({ data: { session_id: "payses_1" } } as any)

    // The payment confirms; the job announces it and the subscriber asks again.
    observed[A0] = [out("tx1", 100_000, TIP - 1)]
    clock.now += 11 * 60_000
    await job.make().run()
    const second = await provider.getWebhookActionAndData({ data: { address: A0 }, rawData: "", headers: {} })

    const after = await store.getAddress(A0)
    const logged = [
      ...container.logger.warn.mock.calls,
      ...container.logger.error.mock.calls,
      ...job.logger.warn.mock.calls,
      ...job.logger.error.mock.calls,
    ]
      .map((call: unknown[]) => String(call[0]))
      .filter((message: string) => message.includes(A0))

    // The payment is either still tracked or named in the log.
    expect(after!.status === "settled" || logged.length > 0).toBe(true)
    expect(second.action).toBeDefined()
  })

  it("Medusa's cancel after a failed authorization is refused for a fully paid session, so that Medusa keeps the payment", async () => {
    const { provider, store } = buildProvider()

    await seed(store, settledRow({ idempotency_key: "payses_1" }))
    const before = await provider.getPaymentStatus({ data: { session_id: "payses_1" } } as any)

    expect(before.status).toBe(PaymentSessionStatus.CAPTURED)

    // payment-module authorizePaymentSession catch: cancelPayment(provider,
    // { data: session data, context: { idempotency_key: undefined } })
    await expect(
      provider.cancelPayment({
        data: { session_id: "payses_1" },
        context: { idempotency_key: undefined },
      } as any)
    ).rejects.toThrow("Payment session with id: payses_1 can't be canceled because it has a captured payment")

    const after = await provider.getPaymentStatus({
      data: { session_id: "payses_1" },
      context: { idempotency_key: "payses_1" },
    } as any)

    expect(after.status).toBe(PaymentSessionStatus.CAPTURED)
  })

  it("capturePayment works with the context Medusa passes (idempotency_key = capture id)", async () => {
    const { provider, store } = buildProvider()

    await seed(store, settledRow({ idempotency_key: "payses_1" }))

    await expect(
      provider.capturePayment({
        data: { session_id: "payses_1" },
        context: { idempotency_key: "capt_01" },
      } as any)
    ).resolves.toBeDefined()
  })

  it("two concurrent re-quotes of a short session hand out one remainder address", async () => {
    const { provider, store } = buildProvider()

    await seed(
      store,
      settledRow({ idempotency_key: "payses_1", paid_satoshis: 40_000, paid_fiat: 40 })
    )

    const input = {
      amount: 100,
      currency_code: "usd",
      data: { session_id: "payses_1" },
    } as any

    const answers = await Promise.all([provider.updatePayment(input), provider.updatePayment(input)])
    const rows = await store.listByKey("payses_1")

    expect(rows).toHaveLength(2)
    expect((answers[0].data as any).address).toBe((answers[1].data as any).address)
  })

  it("paying the remainder address both requests were shown captures the order", async () => {
    const { provider, store } = buildProvider()

    await seed(
      store,
      settledRow({ idempotency_key: "payses_1", paid_satoshis: 40_000, paid_fiat: 40 })
    )

    const input = { amount: 100, currency_code: "usd", data: { session_id: "payses_1" } } as any
    const answers = await Promise.all([provider.updatePayment(input), provider.updatePayment(input)])
    const shown = (answers[0].data as any).address as string
    const paid = (await store.listByKey("payses_1"))[1]

    expect(paid.id).toBe(shown)

    await store.updateAddress(paid.id, {
      status: "settled",
      settled_at: Date.now(),
      paid_satoshis: paid.expected_satoshis,
      paid_fiat: paid.fiat_amount,
      confirmations: 2,
    })

    const status = await provider.getPaymentStatus({ data: { session_id: "payses_1" } } as any)

    expect(status.status).toBe(PaymentSessionStatus.CAPTURED)
  })

  it("the store refuses a second row for the same session and sequence number", async () => {
    const store = new MemoryStore()

    await seed(store, row({ idempotency_key: "payses_1", sequence_no: 1 }))

    await expect(
      store.insertAddress(
        row({ id: addressAt(1), derivation_index: 1, idempotency_key: "payses_1", sequence_no: 1 })
      )
    ).rejects.toThrow()
  })

  it("a payment made before the lock ended is found at the next run and is not re-quoted", async () => {
    const store = new MemoryStore()
    const start = Date.UTC(2026, 11, 3, 12, 0, 0)
    const clock = { now: start }
    const A0 = addressAt(0)

    await seed(
      store,
      row({
        issued_at: start - 590_000,
        price_locked_until: start + 10_000,
        next_check_at: start,
        watch_until: start + 7 * 86_400_000,
      })
    )

    const observed: Record<string, ObservedOutput[]> = {}
    const job = checkerFor(store, observed, clock, { rate: 50_000 })

    await job.make().run() // lock still valid, nothing yet
    clock.now = start + 15_000 // lock ended 5 s ago
    await job.make().run() // the data service has not indexed it yet

    // The customer broadcast at start + 8 s; the service lists it 20 s later.
    observed[A0] = [out("tx1", 100_000, null)]
    clock.now = start + 30_000
    await job.make().run()

    // Past its quote, an address under 3 days old is still read at every run.
    const current = await store.getAddress(A0)

    expect(current!.status).toBe("in_progress")
    expect(job.rates.getRate).not.toHaveBeenCalled()
  })

  it("an extra mempool output that never confirms does not block a confirmed full payment forever", async () => {
    const store = new MemoryStore()
    const clock = { now: Date.now() }
    const A0 = addressAt(0)
    let tip = TIP

    await seed(store, row({ price_locked_until: clock.now + 600_000, next_check_at: clock.now }))

    // Full payment confirmed; a third party adds 1 satoshi that is later dropped.
    const observed = { [A0]: [out("tx1", 100_000, TIP), out("dust", 1, null)] }
    const job = checkerFor(store, observed, clock, { tip: () => tip })

    for (let i = 0; i < 10; i += 1) {
      await job.make().run()
      tip += 1
      clock.now += 15_000
    }

    expect((await store.getAddress(A0))!.status).toBe("settled")
    // The unconfirmed extra is not counted, and it raises no alert of its own.
    const dust = (await store.listOutputs([A0])).find((output) => output.txid === "dust")!

    expect(dust.kind).toBe("late")
    expect(job.logger.error).not.toHaveBeenCalled()
    expect((await store.getAddress(A0))!.paid_satoshis).toBe(100_000)
  })

  it("two partial outputs settle together once both are confirmed", async () => {
    const store = new MemoryStore()
    const clock = { now: Date.now() }
    const A0 = addressAt(0)

    await seed(store, row({ price_locked_until: clock.now + 600_000, next_check_at: clock.now }))

    const observed = { [A0]: [out("tx1", 60_000, TIP - 1), out("tx2", 40_000, null)] }
    const job = checkerFor(store, observed, clock)

    await job.make().run()
    expect((await store.getAddress(A0))!.status).toBe("in_progress")

    observed[A0] = [out("tx1", 60_000, TIP - 1), out("tx2", 40_000, TIP - 1)]
    clock.now += 15_000
    await job.make().run()

    const settled = await store.getAddress(A0)

    expect(settled!.status).toBe("settled")
    expect(settled!.paid_satoshis).toBe(100_000)
  })

  it("canceling a session with a counted payment keeps the address watched and names it in the log", async () => {
    const { provider, store, container } = buildProvider()
    const A0 = addressAt(0)

    await seed(store, row({ status: "in_progress", idempotency_key: "payses_1" }))
    await store.claimOutput({
      id: "tx9:0",
      txid: "tx9",
      vout: 0,
      address: A0,
      satoshis: 100_000,
      block_height: null,
      first_seen_at: Date.now(),
      reported_by: "whatsonchain",
      kind: "counted",
    })

    await provider.cancelPayment({ data: { session_id: "payses_1" } } as any)

    const kept = await store.getAddress(A0)

    expect(kept!.status).toBe("in_progress")
    expect(kept!.canceled_at).toBeNull()
    expect(container.logger.error).toHaveBeenCalledWith(expect.stringContaining(A0))
    expect(container.logger.error).toHaveBeenCalledWith(expect.stringContaining("tx9"))
  })

  it("canceling an unpaid session still cancels it", async () => {
    const { provider, store } = buildProvider()

    await seed(store, row({ idempotency_key: "payses_1" }))
    await provider.cancelPayment({ data: { session_id: "payses_1" } } as any)

    expect((await store.getAddress(addressAt(0)))!.status).toBe("canceled")
  })

  it("a 1 satoshi payment places the order with payment status Awaiting, and is not captured", async () => {
    const { provider, store, container } = buildProvider()
    const A0 = addressAt(0)

    await seed(store, row({ status: "in_progress", observed_seq: 1, session_id: "payses_1" }))
    await store.claimOutput({
      id: "dust:0",
      txid: "dust",
      vout: 0,
      address: A0,
      satoshis: 1,
      block_height: null,
      first_seen_at: Date.now(),
      reported_by: "whatsonchain",
      kind: "counted",
    })
    container.paymentSessionService.update.mockResolvedValue({})

    const result = await provider.getWebhookActionAndData({
      data: { address: A0 },
      rawData: "",
      headers: {},
    })

    // PENDING_AUTHORIZATION makes the subscriber run completeCartWorkflow.
    expect(result.action).toBe(PaymentActions.PENDING_AUTHORIZATION)
  })

  it("a JPY shortfall below one yen is not paid: it gets a remainder address for the satoshis still due", async () => {
    const rates = buildRates(7_500)
    const { provider, store } = buildProvider({}, { rates })

    // 1500 JPY at 7500 JPY/BSV is 20,000,000 sats; 100 sats (0.0075 JPY) are missing.
    await seed(
      store,
      settledRow({
        idempotency_key: "payses_1",
        currency_code: "jpy",
        fiat_amount: 1500,
        bsv_price: 7_500,
        expected_satoshis: 20_000_000,
        paid_satoshis: 19_999_900,
        paid_fiat: 1500,
      })
    )

    await expect(provider.capturePayment(sessionInput() as any)).rejects.toThrow(/Cannot capture/)

    const result = await provider.updatePayment({
      amount: 1500,
      currency_code: "jpy",
      data: { session_id: "payses_1" },
    } as any)
    const rows = await store.listByKey("payses_1")

    // The remainder is worked out exactly and rounded up in satoshis.
    expect({ rows: rows.length, satoshis: rows[1].expected_satoshis, status: result.status }).toEqual({
      rows: 2,
      satoshis: 100,
      status: PaymentSessionStatus.PENDING_AUTHORIZATION,
    })
    expect(result.data!.underpaid).toBe(true)
  })

  it("a USD shortfall worth less than half a cent gets a remainder address, never counts as paid", async () => {
    const { provider, store } = buildProvider()

    // 100 USD quoted at 100,000 USD/BSV = 100,000 sats; 4 sats (0.4 cent) missing.
    await seed(
      store,
      settledRow({ idempotency_key: "payses_1", paid_satoshis: 99_996, paid_fiat: 100 })
    )

    const result = await provider.updatePayment({
      amount: 100,
      currency_code: "usd",
      data: { session_id: "payses_1" },
    } as any)
    const rows = await store.listByKey("payses_1")

    expect(rows).toHaveLength(2)
    expect(rows[1].expected_satoshis).toBeGreaterThanOrEqual(1)
    expect(result.status).toBe(PaymentSessionStatus.PENDING_AUTHORIZATION)
  })

  it("keeps a sub-cent remainder as a plain decimal, not rounded to 0.00 and free of binary noise", async () => {
    const { provider, store } = buildProvider()

    // 100 - 99.996 is 0.004000000000005 in binary floating point.
    await seed(
      store,
      settledRow({ idempotency_key: "payses_1", paid_satoshis: 99_996, paid_fiat: 100 })
    )

    const result = await provider.updatePayment({
      amount: 100,
      currency_code: "usd",
      data: { session_id: "payses_1" },
    } as any)
    const rows = await store.listByKey("payses_1")

    expect(rows[1].fiat_amount).toBe(0.004)
    expect(String(rows[1].fiat_amount)).toBe("0.004")
    expect(result.data!.expected_fiat).toBe(0.004)
    expect(rows[1].expected_satoshis).toBe(4)
  })

  it("a shortfall of 1 satoshi gets a remainder of at least 1 satoshi", async () => {
    const { provider, store } = buildProvider({}, { rates: buildRates(10_000_000) })

    await seed(
      store,
      settledRow({ idempotency_key: "payses_1", paid_satoshis: 99_999, paid_fiat: 100 })
    )

    await provider.updatePayment({
      amount: 100,
      currency_code: "usd",
      data: { session_id: "payses_1" },
    } as any)

    const rows = await store.listByKey("payses_1")

    expect(rows).toHaveLength(2)
    expect(rows[1].expected_satoshis).toBe(1)
  })

  it("a run that outlives its lease cannot undo what a newer run settled", async () => {
    const store = new MemoryStore()
    const clock = { now: Date.now() }
    const A0 = addressAt(0)

    await seed(store, row({ status: "in_progress", next_check_at: clock.now, price_locked_until: clock.now + 600_000 }))
    await store.claimOutput({
      id: "tx1:0",
      txid: "tx1",
      vout: 0,
      address: A0,
      satoshis: 100_000,
      block_height: 1000,
      first_seen_at: clock.now,
      reported_by: "whatsonchain",
      kind: "counted",
    })

    const observed = { [A0]: [out("tx1", 100_000, 1000)] }
    // Worker 1 read the tip (1000, one confirmation) and its due rows, then
    // waits on a slow data service past the 60 s lease.
    let release!: () => void
    const slow = new Promise<void>((done) => (release = done))
    const old = checkerFor(store, observed, clock, { tip: () => 1000 })
    const readOld = old.reader.readAddresses.getMockImplementation()!

    old.reader.readAddresses.mockImplementation(async (watched: any) => {
      await slow

      return readOld(watched)
    })
    const oldRun = old.make().run()

    await new Promise((done) => setImmediate(done))
    // Worker 2 takes the expired lease: a new block, the row settles.
    const fresh = checkerFor(store, observed, clock, { tip: () => 1001 })

    await fresh.make().run()
    expect((await store.getAddress(A0))!.status).toBe("settled")

    release()
    await oldRun

    expect((await store.getAddress(A0))!.status).toBe("settled")
  })
})

describe("data services", () => {
  it("a 429 seen by the provider's own reader does not disable that service for the life of the process", async () => {
    let wocCalls = 0
    const { fetch } = mockFetch({
      [`${WOC}/addresses/history/all`]: (_url, init) => {
        wocCalls += 1

        return wocCalls === 1
          ? { status: 429, body: "" }
          : {
              body: (JSON.parse(String(init.body)).addresses as string[]).map((address) => ({
                address,
                confirmed: { result: [], error: "" },
                unconfirmed: { result: [], error: "" },
              })),
            }
      },
      [`${BITAILS}/address/`]: () => ({ body: [{ address: addressAt(0), histories: [] }] }),
    })
    const { reader, time } = buildChainReader({
      providers: [
        { name: "whatsonchain", baseUrl: WOC },
        { name: "bitails", baseUrl: BITAILS },
      ],
      fetch,
    })

    await reader.addressHistory([addressAt(0)])
    // An hour later, with no cooldown in force.
    time.state.now += 3_600_000
    expect(await reader.addressHistory([addressAt(1)])).toEqual(
      new Map([[addressAt(1), { used: false, operator: "whatsonchain" }]])
    )

    expect(wocCalls).toBe(2)
  })

  it("a data service that times out is not tried again for every batch of the same run", async () => {
    let wocHistory = 0
    const { fetch } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => {
        wocHistory += 1
        // What AbortSignal.timeout(10 s) produces for a service that hangs.
        throw new Error("The operation was aborted due to timeout")
      },
      [`${BITAILS}/address/unspent/multi`]: (_url, init) => ({
        body: JSON.parse(String(init.body)).addresses.map((address: string) => ({ address, unspent: [] })),
      }),
    })
    const { reader } = buildChainReader({
      providers: [
        { name: "whatsonchain", baseUrl: WOC },
        { name: "bitails", baseUrl: BITAILS, limits: { perDay: 100_000 } },
      ],
      fetch,
    })
    const watched = Array.from({ length: 60 }, (_, index) => {
      const address = addressAt(index)

      return { address, script: scriptForAddress(address) }
    })

    await reader.readAddresses(watched)

    // 3 batches, but a service that did not answer is asked only once per run.
    expect(wocHistory).toBe(1)
  })
})
