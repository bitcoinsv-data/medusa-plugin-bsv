import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { readFileSync } from "fs"
import path from "path"

import { adminOrderView, BADGE, badgesOf, networkOf, STATUS, statusOf, viewOf } from "../admin-view"
import { settingsFor } from "../settings"
import { account, addressAt, row, seed, settledRow } from "./helpers"

const A0 = addressAt(0)

async function claim(
  store: MemoryStore,
  txid: string,
  kind: "counted" | "late" | "before_issue" | "rejected",
  address = A0,
  satoshis = 5_000,
  seenAt = Date.now() + 60_000
) {
  await store.claimOutput({
    id: `${txid}:0`,
    txid,
    vout: 0,
    address,
    satoshis,
    block_height: null,
    first_seen_at: seenAt,
    reported_by: "bananablocks",
    kind,
  })
}

const session = (extra: Record<string, unknown> = {}) => ({
  provider_id: "pp_bsv_bsv",
  data: {
    session_id: "payses_1",
    fiat_amount: 100,
    currency_code: "usd",
    paid_fiat: 100,
    required_confirmations: 2,
    ...extra,
  },
})

describe("adminOrderView", () => {
  it("lists the counted and the set-aside outputs of each address, and not the ones older than the address", async () => {
    const store = new MemoryStore()

    await seed(store, settledRow())
    await claim(store, "txC", "counted", A0, 100_000)
    await claim(store, "txL", "late")
    await claim(store, "txB", "before_issue")

    const [view] = await adminOrderView(store, [session({ overpaid: true })])

    expect(view.session_id).toBe("payses_1")
    expect(view.overpaid).toBe(true)
    expect(view.underpaid).toBe(false)
    expect(view).not.toHaveProperty("invalid")
    expect(view.payments[0]).not.toHaveProperty("invalid")
    expect(view.payments[0].outputs).toEqual([
      expect.objectContaining({ txid: "txC", satoshis: 100_000, confirmations: 0 }),
    ])
    expect(view.payments[0].extra).toEqual([expect.objectContaining({ txid: "txL", satoshis: 5_000 })])
    expect(view.payments[0].late).toEqual([])
  })

  it("lists an output set aside when the address settled with the later ones", async () => {
    const store = new MemoryStore()
    const settledAt = Date.now()

    await seed(store, settledRow({ settled_at: settledAt }))
    await claim(store, "txC", "counted", A0, 100_000)
    await claim(store, "txS", "late", A0, 1, settledAt - 1_000)
    await claim(store, "txL", "late", A0, 5_000, settledAt + 1_000)

    const [view] = await adminOrderView(store, [session()])

    expect(view.payments[0].extra.map((output) => output.txid).sort()).toEqual(["txL", "txS"])
  })

  it("shows the monitoring date and the failed-to-confirm flag while its alert is there", async () => {
    const store = new MemoryStore()
    const lock = Date.now() - 1000

    await seed(store, row({ status: "in_progress", price_locked_until: lock }))
    await claim(store, "txC", "counted", A0, 100_000)

    let [view] = await adminOrderView(store, [session()])

    expect(view.failed_to_confirm).toBe(false)
    expect(view.payments[0].monitoring_until).toBe(lock + 1440 * 60_000)

    await store.claimAlert(`failed_to_confirm:${A0}:txC`, null)
    ;[view] = await adminOrderView(store, [session()])
    expect(view.failed_to_confirm).toBe(true)
    expect(view.payments[0].failed_to_confirm).toBe(true)

    await store.clearAlert(`failed_to_confirm:${A0}:txC`)
    ;[view] = await adminOrderView(store, [session()])
    expect(view.failed_to_confirm).toBe(false)
  })

  it("keeps the order of a payment that the network dropped, with nothing received", async () => {
    const store = new MemoryStore()

    await seed(store, row())
    expect(await adminOrderView(store, [session({ paid_fiat: 0 })])).toEqual([])
    await claim(store, "txR", "rejected", A0, 100_000)

    const [view] = await adminOrderView(store, [session({ paid_fiat: 0 })])

    expect(view).toMatchObject({ paid_fiat: 0, due_fiat: 100, underpaid: false })
    expect(view.payments[0]).toMatchObject({ payment_status: 0, outputs: [], late: [], extra: [] })
  })

  it("judges every address of a session: the one that was completed later, and money after it", async () => {
    const store = new MemoryStore()
    const settings = settingsFor({ xpub: "x" })
    const first = settledRow()
    const second = settledRow({
      id: addressAt(1),
      derivation_index: 1,
      sequence_no: 1,
      fiat_amount: 40,
      expected_satoshis: 40_000,
      paid_satoshis: 40_000,
      paid_fiat: 40,
    })
    const waiting = { ...second, status: "new" as const, settled_at: null, paid_satoshis: 0, paid_fiat: 0 }
    const badges = async (item: typeof first, all: (typeof first)[]) =>
      badgesOf(item, await viewOf(store, item, [], settings), settings, all)

    expect(await badges(first, [first, second])).toEqual([])
    expect(await badges(second, [first, second])).toEqual([BADGE.overpaid])
    expect(await badges(waiting, [first, waiting])).toEqual([])

    const short = { ...first, paid_satoshis: 60_000, paid_fiat: 60 }

    expect(await badges(short, [short, waiting])).toEqual([BADGE.underpaid])
    expect(await badges(short, [short, second])).toEqual([])
    // The rest is on its way to the first address.
    expect(
      await badges(short, [{ ...short, status: "in_progress" as const, settled_at: null }, waiting])
    ).toEqual([])
  })

  it("marks an address of the test network", () => {
    expect(networkOf("mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn")).toBe("test")
    expect(networkOf("n3GNqMveyvaPvUbH469vDRadqpJMPc84JA")).toBe("test")
    expect(networkOf(A0)).toBe("main")
  })

  it("has the badges of each case", async () => {
    const settings = settingsFor({ xpub: "x" })
    const badges = async (over: Parameters<typeof row>[0], claims: [string, "counted" | "late", number][]) => {
      const store = new MemoryStore()
      const address = row(over)

      await seed(store, address)
      for (const [txid, kind, satoshis] of claims) {
        await claim(store, txid, kind, A0, satoshis)
      }

      const payment = await viewOf(store, address, await store.listOutputs([A0]), settings)

      return { status: statusOf(address, payment), badges: badgesOf(address, payment, settings) }
    }
    const canceled = { status: "canceled" as const, canceled_at: Date.now() - 1000 }

    expect(await badges(canceled, [["txL", "late", 100_000]])).toEqual({
      status: STATUS.cancelled,
      badges: [BADGE.paidLate],
    })
    expect(await badges(canceled, [["txL", "late", 40_000]])).toEqual({
      status: STATUS.cancelled,
      badges: [BADGE.paidPartial],
    })
    expect(await badges(canceled, [["txA", "counted", 40_000], ["txL", "late", 60_000]])).toEqual({
      status: STATUS.cancelled,
      badges: [BADGE.paidLate],
    })
    expect(await badges({ status: "new" }, [["txA", "counted", 40_000]])).toEqual({
      status: STATUS.pending,
      badges: [],
    })
    expect(
      await badges({ status: "settled", settled_at: Date.now() - 1000, paid_satoshis: 100_000, paid_fiat: 100 }, [
        ["txC", "counted", 100_000],
        ["txX", "late", 5_000],
      ])
    ).toEqual({ status: STATUS.complete, badges: [BADGE.multiplePayments] })
    expect(await badges({ status: "in_progress" }, [["txC", "counted", 100_000]])).toEqual({
      status: STATUS.confirming,
      badges: [],
    })
  })

  it("marks Underpaid as the order page does, for the whole payment session", () => {
    const settings = settingsFor({ xpub: "x" })
    const short = row({
      status: "settled",
      settled_at: Date.now() - 5000,
      paid_satoshis: 40_000,
      paid_fiat: 40,
      txid: "txS",
    })
    const payment = {
      outputs: [],
      late: [],
      extra: [],
      network: "main",
      invalid: false,
      failed_to_confirm: false,
    } as never
    const next = (over: Parameters<typeof row>[0]) =>
      row({ id: addressAt(1), derivation_index: 1, sequence_no: 1, fiat_amount: 60, expected_satoshis: 60_000, ...over })

    // Short, and the remainder not paid yet.
    expect(badgesOf(short, payment, settings, [short, next({ status: "new" })])).toEqual([BADGE.underpaid])
    // The remainder is being confirmed: the order page shows Confirming only.
    expect(badgesOf(short, payment, settings, [short, next({ status: "in_progress" })])).toEqual([])
    // Topped up on the second address: no longer underpaid.
    expect(
      badgesOf(short, payment, settings, [
        short,
        next({ status: "settled", settled_at: Date.now(), paid_satoshis: 60_000, paid_fiat: 60 }),
      ])
    ).toEqual([])
  })

  it("gives what is still due, not rounded to the currency, so a sub-cent remainder is not 0", async () => {
    const store = new MemoryStore()

    // 100 USD quoted for 100,000 sats; 99,996 arrived (0.4 cent short), the remainder handed out.
    await seed(
      store,
      settledRow({ paid_satoshis: 99_996, paid_fiat: 100 }),
      row({ id: addressAt(1), derivation_index: 1, sequence_no: 1, fiat_amount: 0.004, expected_satoshis: 4 })
    )

    const [view] = await adminOrderView(store, [session({ underpaid: true })])

    expect(view.paid_fiat - view.fiat_amount).toBe(0)
    expect(view.due_fiat).toBe(0.004)
  })

  it("shows a short open payment and a short late payment together", async () => {
    const store = new MemoryStore()

    await seed(
      store,
      row({ status: "canceled", canceled_at: Date.now() - 1000 }),
      row({ id: addressAt(1), derivation_index: 1, sequence_no: 1, status: "in_progress" })
    )
    await claim(store, "txL", "late", A0, 30_000)
    await claim(store, "txO", "counted", addressAt(1), 20_000)

    const [view] = await adminOrderView(store, [session({ underpaid: true, paid_fiat: 0 })])

    expect(view.underpaid).toBe(true)
    expect(view.payments[0].late).toEqual([expect.objectContaining({ txid: "txL" })])
    expect(view.payments[0].late_full).toBe(false)
  })

  it("lists money after the cancel as Multiple payments when the address was already paid in full", async () => {
    const store = new MemoryStore()

    await seed(store, row({ status: "canceled", canceled_at: Date.now() - 1000 }))
    await claim(store, "txC", "counted", A0, 100_000)
    await claim(store, "txL", "late", A0, 5_000)

    const [view] = await adminOrderView(store, [session({ paid_fiat: 0 })])

    expect(view.payments[0].late).toEqual([])
    expect(view.payments[0].late_full).toBe(false)
    expect(view.payments[0].extra).toEqual([expect.objectContaining({ txid: "txL" })])
  })

  it("uses the names the order page shows", () => {
    const widget = readFileSync(path.join(__dirname, "../../../../admin/widgets/bsv-payment.tsx"), "utf8")

    for (const name of [STATUS.confirming, ...Object.values(BADGE)]) {
      expect(widget).toContain(name)
    }
  })

  it("counts the confirmations of an output from the stored chain tip", async () => {
    const store = new MemoryStore()

    await seed(store, settledRow())
    await store.setWindow(`tip:${account.id}`, { value: `1000:${Date.now()}` })
    await store.claimOutput({
      id: "txC:0",
      txid: "txC",
      vout: 0,
      address: A0,
      satoshis: 100_000,
      block_height: 998,
      first_seen_at: Date.now(),
      reported_by: "bananablocks",
      kind: "counted",
    })

    const [view] = await adminOrderView(store, [session()])

    expect(view.payments[0].outputs[0].confirmations).toBe(3)
  })

  it("leaves out a session the customer never paid into, and sessions of other providers", async () => {
    const store = new MemoryStore()

    await seed(store, row({ canceled_at: Date.now() }))

    expect(await adminOrderView(store, [session()])).toEqual([])

    await claim(store, "txL", "before_issue")
    expect(await adminOrderView(store, [session()])).toEqual([])

    await claim(store, "txM", "late")
    expect(await adminOrderView(store, [session()])).toHaveLength(1)
    expect(
      await adminOrderView(store, [{ provider_id: "pp_stripe_stripe", data: session().data }])
    ).toEqual([])
    expect(await adminOrderView(store, [{ provider_id: "pp_bsv_bsv", data: {} }])).toEqual([])
  })
})
