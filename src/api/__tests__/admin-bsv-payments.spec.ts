import { PolicyOperation } from "@medusajs/framework/utils"

import { MemoryStore } from "../../modules/bsv-payment/__tests__/memory-store"
import { addressAt, row, seed, settledRow } from "../../providers/bsv/core/__tests__/helpers"
import { GET } from "../admin/bsv/payments/route"
import middlewares from "../middlewares"

const mockStore: { current?: MemoryStore } = {}

jest.mock("../../providers/bsv/core/runtime", () => ({
  bindContainer: jest.fn(),
  sharedStore: () => mockStore.current,
}))

const NOW = Date.now()

/** Medusa's tables the list walks to find an order, answered by a stub of query.graph. */
const tables: Record<string, Record<string, unknown>[]> = {
  payment_session: [
    { id: "payses_extra", payment_collection_id: "pc_2" },
    { id: "payses_clean", payment_collection_id: "pc_1" },
    { id: "payses_short", payment_collection_id: "pc_2" },
    { id: "payses_open", payment_collection_id: "pc_2" },
    { id: "payses_topped", payment_collection_id: "pc_1" },
    { id: "payses_failed", payment_collection_id: "pc_1" },
  ],
  cart_payment_collection: [
    { cart_id: "cart_1", payment_collection_id: "pc_1" },
    { cart_id: "cart_2", payment_collection_id: "pc_2" },
  ],
  order_cart: [
    { order_id: "order_1", cart_id: "cart_1" },
    { order_id: "order_2", cart_id: "cart_2" },
  ],
  order: [
    { id: "order_1", display_id: 1001 },
    { id: "order_2", display_id: 1002 },
  ],
}

function graph({ entity, filters }: { entity: string; filters: Record<string, unknown> }) {
  const data = (tables[entity] ?? []).filter((item) =>
    Object.entries(filters).every(([key, wanted]) =>
      Array.isArray(wanted) ? wanted.includes(item[key]) : item[key] === wanted
    )
  )

  return Promise.resolve({ data })
}

async function list(query: Record<string, unknown> = {}) {
  const json = jest.fn()

  await GET(
    {
      query,
      scope: {
        resolve: (key: string) => (key === "query" ? { graph } : { modules: {} }),
      },
    } as never,
    { json } as never
  )

  return json.mock.calls[0][0] as {
    payments: Record<string, any>[]
    count: number
    limit: number
    offset: number
  }
}

const claim = (address: string, txid: string, satoshis: number, kind: "counted" | "late" = "counted") =>
  mockStore.current!.claimOutput({
    id: `${txid}:0`,
    txid,
    vout: 0,
    address,
    satoshis,
    block_height: 900,
    first_seen_at: NOW - 1000,
    reported_by: "whatsonchain",
    kind,
  })

const A = (index: number) => addressAt(index)
const address = (index: number, overrides: Parameters<typeof row>[0]) =>
  row({
    id: A(index),
    derivation_index: index,
    issued_at: NOW - 100_000 + index * 1000,
    ...overrides,
  })

describe("GET /admin/bsv/payments", () => {
  beforeEach(async () => {
    mockStore.current = new MemoryStore()

    const paid = { status: "settled" as const, settled_at: NOW - 5000, paid_satoshis: 100_000, paid_fiat: 100 }

    await seed(
      mockStore.current,
      // Paid, and no order: the session's cart was never completed.
      address(0, { ...paid, idempotency_key: "payses_none", session_id: "payses_none", txid: "txN" }),
      // Paid, with one more payment set aside.
      address(1, { ...paid, idempotency_key: "payses_extra", session_id: "payses_extra", txid: "txE" }),
      address(2, { ...paid, idempotency_key: "payses_clean", session_id: "payses_clean", txid: "txC" }),
      // A short payment, and the address for the rest not paid yet.
      address(3, {
        status: "settled",
        settled_at: NOW - 5000,
        paid_satoshis: 40_000,
        paid_fiat: 40,
        idempotency_key: "payses_short",
        session_id: "payses_short",
        txid: "txS",
      }),
      address(4, { status: "in_progress", idempotency_key: "payses_open", session_id: "payses_open" }),
      // Nothing received: never listed.
      address(5, { status: "new", idempotency_key: "payses_empty" }),
      address(6, {
        status: "new",
        idempotency_key: "payses_short",
        session_id: "payses_short",
        sequence_no: 1,
        fiat_amount: 60,
        expected_satoshis: 60_000,
      })
    )
    await claim(A(0), "txN", 100_000)
    await claim(A(1), "txE", 100_000)
    await claim(A(1), "txX", 5_000, "late")
    await claim(A(2), "txC", 100_000)
    await claim(A(3), "txS", 40_000)
    await claim(A(4), "txO", 100_000)
  })

  it("lists every address that received money, newest first, with its columns filled", async () => {
    const result = await list()

    expect(result.count).toBe(5)
    expect(result.limit).toBe(20)
    expect(result.offset).toBe(0)
    expect(result.payments.map((payment) => payment.address)).toEqual([A(4), A(3), A(2), A(1), A(0)])
    expect(result.payments.find((payment) => payment.address === A(2))).toEqual({
      address: A(2),
      session_id: "payses_clean",
      txid: "txC",
      order_id: "order_1",
      order_display_id: 1001,
      currency_code: "usd",
      amount: 100,
      amount_bsv: "0.00100000",
      status: "Complete",
      badges: [],
      updated_at: expect.any(Number),
    })
  })

  it("shows a paid row with no order as a pending order", async () => {
    const [none] = (await list({ q: A(0) })).payments

    expect(none.order_id).toBeNull()
    expect(none.order_display_id).toBeNull()
  })

  it("keeps the rows with a badge or with no order under Unusual", async () => {
    const result = await list({ status: "unusual" })

    expect(result.payments.map((payment) => payment.address)).toEqual([A(3), A(1), A(0)])
    expect(result.count).toBe(3)
    expect(result.payments[0].badges).toEqual(["Underpaid"])
    expect(result.payments[1].badges).toEqual(["Multiple payments"])
  })

  it("shows Underpaid as the order page does: not once the customer paid the rest", async () => {
    await seed(
      mockStore.current!,
      address(7, {
        status: "settled",
        settled_at: NOW - 5000,
        paid_satoshis: 40_000,
        paid_fiat: 40,
        idempotency_key: "payses_topped",
        session_id: "payses_topped",
        txid: "txT1",
      }),
      address(8, {
        status: "settled",
        settled_at: NOW - 4000,
        paid_satoshis: 60_000,
        paid_fiat: 60,
        fiat_amount: 60,
        expected_satoshis: 60_000,
        idempotency_key: "payses_topped",
        session_id: "payses_topped",
        sequence_no: 1,
        txid: "txT2",
      })
    )
    await claim(A(7), "txT1", 40_000)
    await claim(A(8), "txT2", 60_000)

    const all = (await list()).payments

    expect(all.find((payment) => payment.address === A(7))!.badges).toEqual([])
    expect(all.find((payment) => payment.address === A(8))!.badges).toEqual([])

    const unusual = await list({ status: "unusual" })

    expect(unusual.payments.map((payment) => payment.address)).toEqual([A(3), A(1), A(0)])
    expect(unusual.count).toBe(3)
  })

  it("keeps a payment that failed to confirm under Unusual, its order placed", async () => {
    await seed(
      mockStore.current!,
      address(9, {
        status: "in_progress",
        idempotency_key: "payses_failed",
        session_id: "payses_failed",
        txid: "txF",
      })
    )
    await claim(A(9), "txF", 100_000)
    await mockStore.current!.claimAlert(`failed_to_confirm:${A(9)}:txF`, null)

    const unusual = await list({ status: "unusual" })
    const failed = unusual.payments.find((payment) => payment.address === A(9))!

    expect(failed.order_display_id).toBe(1001)
    expect(failed.status).toBe("Invalid")
    expect(unusual.count).toBe(4)
  })

  it("filters by status", async () => {
    expect((await list({ status: "pending" })).payments.map((payment) => payment.address)).toEqual([A(4)])
    expect((await list({ status: "complete" })).payments.map((payment) => payment.address)).toEqual([
      A(3),
      A(2),
      A(1),
      A(0),
    ])
    expect((await list({ status: "cancelled" })).count).toBe(0)
  })

  it("searches the address, the txid and the order number", async () => {
    expect((await list({ q: A(3).slice(3, 12) })).payments.map((payment) => payment.address)).toEqual([A(3)])
    expect((await list({ q: "txX" })).payments.map((payment) => payment.address)).toEqual([A(1)])
    expect((await list({ q: "#1001" })).payments.map((payment) => payment.address)).toEqual([A(2)])
    expect((await list({ q: "1001" })).payments.map((payment) => payment.address)).toEqual([A(2)])
  })

  it("matches a % in the search text literally", async () => {
    expect((await list({ q: "%" })).count).toBe(0)
    expect((await list({ q: "tx%" })).count).toBe(0)
  })

  it("pages 20 rows at a time, under every filter", async () => {
    mockStore.current = new MemoryStore()

    for (let index = 0; index < 21; index += 1) {
      await seed(
        mockStore.current,
        settledRow({
          id: `${A(index)}`,
          derivation_index: index,
          idempotency_key: `payses_lone_${index}`,
          issued_at: NOW - 100_000 + index * 1000,
        })
      )
      await claim(A(index), `tx${index}`, 100_000)
    }

    for (const status of ["all", "unusual"]) {
      const first = await list({ status })
      const second = await list({ status, offset: 20 })

      expect(first.count).toBe(21)
      expect(first.payments).toHaveLength(20)
      expect(second.payments).toHaveLength(1)
      expect(second.payments[0].address).toBe(A(0))
    }
  })

  it("lets a failed order lookup reach the route instead of listing rows with no order", async () => {
    const json = jest.fn()
    const failure = new Error("query.graph failed")

    await expect(
      GET(
        {
          query: {},
          scope: {
            resolve: (key: string) =>
              key === "query" ? { graph: () => Promise.reject(failure) } : { modules: {} },
          },
        } as never,
        { json } as never
      )
    ).rejects.toBe(failure)
    expect(json).not.toHaveBeenCalled()
  })

  it("cuts the limit to 100", async () => {
    expect((await list({ limit: "500" })).limit).toBe(100)
    expect((await list({ limit: "0" })).limit).toBe(20)
  })

  it("needs Medusa's read access to payments", () => {
    expect(middlewares.routes).toEqual([
      expect.objectContaining({
        matcher: "/admin/bsv/payments",
        methods: ["GET"],
        policies: [{ resource: "payment", operation: PolicyOperation.read }],
      }),
    ])
  })
})
