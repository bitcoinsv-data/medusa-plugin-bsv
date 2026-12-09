import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { adminOrderView } from "../admin-view"
import { account, addressAt, row, seed, settledRow } from "./helpers"

const A0 = addressAt(0)

async function claim(
  store: MemoryStore,
  txid: string,
  kind: "counted" | "late" | "before_issue",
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
  it("lists the counted and the late outputs of each address, and not the ones older than the address", async () => {
    const store = new MemoryStore()

    await seed(store, settledRow({ invalid_at: 5 }))
    await claim(store, "txC", "counted", A0, 100_000)
    await claim(store, "txL", "late")
    await claim(store, "txB", "before_issue")

    const [view] = await adminOrderView(store, [session({ overpaid: true })])

    expect(view.session_id).toBe("payses_1")
    expect(view.overpaid).toBe(true)
    expect(view.underpaid).toBe(false)
    expect(view.invalid).toBe(true)
    expect(view.payments[0].invalid).toBe(true)
    expect(view.payments[0].outputs).toEqual([
      expect.objectContaining({ txid: "txC", satoshis: 100_000, confirmations: 0 }),
    ])
    expect(view.payments[0].late_outputs).toEqual([
      expect.objectContaining({ txid: "txL", satoshis: 5_000 }),
    ])
    expect(view.late_outputs.map((output) => output.txid)).toEqual(["txL"])
  })

  it("leaves out an output that was still unconfirmed when the address settled", async () => {
    const store = new MemoryStore()
    const settledAt = Date.now()

    await seed(store, settledRow({ settled_at: settledAt }))
    await claim(store, "txC", "counted", A0, 100_000)
    await claim(store, "txS", "late", A0, 1, settledAt - 1_000)
    await claim(store, "txL", "late", A0, 5_000, settledAt + 1_000)

    const [view] = await adminOrderView(store, [session()])

    expect(view.payments[0].late_outputs.map((output) => output.txid)).toEqual(["txL"])
    expect(view.late_outputs.map((output) => output.txid)).toEqual(["txL"])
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
