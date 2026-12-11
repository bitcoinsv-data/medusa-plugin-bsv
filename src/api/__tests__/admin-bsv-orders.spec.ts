import { MemoryStore } from "../../modules/bsv-payment/__tests__/memory-store"
import { addressAt, seed, settledRow } from "../../providers/bsv/core/__tests__/helpers"
import { GET } from "../admin/bsv/orders/[id]/route"

const mockStore: { current?: MemoryStore } = {}

jest.mock("../../providers/bsv/core/runtime", () => ({
  bindContainer: jest.fn(),
  sharedStore: () => mockStore.current,
}))

function call(orders: unknown[]) {
  const graph = jest.fn(async () => ({ data: orders }))
  const json = jest.fn()

  return {
    graph,
    json,
    run: () =>
      GET(
        {
          params: { id: "order_1" },
          scope: { resolve: () => ({ graph }) },
        } as never,
        { json } as never
      ),
  }
}

describe("GET /admin/bsv/orders/:id", () => {
  beforeEach(async () => {
    mockStore.current = new MemoryStore()
    await seed(mockStore.current, settledRow())
    await mockStore.current.claimOutput({
      id: "txL:0",
      txid: "txL",
      vout: 0,
      address: addressAt(0),
      satoshis: 5_000,
      block_height: null,
      first_seen_at: Date.now(),
      reported_by: "bananablocks",
      kind: "late",
    })
  })

  it("returns the BSV sessions of the order with the lists the session data leaves out", async () => {
    const { run, json, graph } = call([
      {
        id: "order_1",
        payment_collections: [
          {
            payment_sessions: [
              { provider_id: "pp_stripe_stripe", data: { id: "pi_1" } },
              {
                provider_id: "pp_bsv_bsv",
                data: { session_id: "payses_1", fiat_amount: 100, currency_code: "usd", paid_fiat: 100 },
              },
            ],
          },
        ],
      },
    ])

    await run()

    expect(graph).toHaveBeenCalledWith(expect.objectContaining({ entity: "order", filters: { id: "order_1" } }))

    const { sessions } = json.mock.calls[0][0]

    expect(sessions).toHaveLength(1)
    expect(sessions[0].payments[0].extra).toEqual([expect.objectContaining({ txid: "txL", satoshis: 5_000 })])
  })

  it("returns no sessions for an order that does not exist", async () => {
    const { run, json } = call([])

    await run()

    expect(json).toHaveBeenCalledWith({ sessions: [] })
  })
})
