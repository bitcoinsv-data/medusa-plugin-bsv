import { Modules } from "@medusajs/framework/utils"

import { MemoryStore } from "../../modules/bsv-payment/__tests__/memory-store"
import { buildShop, MINUTE, output, TIP } from "../../providers/bsv/core/__tests__/shop"
import { POST } from "../store/bsv/payment-sessions/[id]/route"

const mockStore: { current?: MemoryStore } = {}

jest.mock("../../providers/bsv/core/runtime", () => ({
  bindContainer: jest.fn(),
  sharedStore: () => mockStore.current,
  appContainer: () => undefined,
}))

/** Calls the route. `meanwhile` runs after the provider answered and before Medusa stores the answer. */
async function requote(shop: ReturnType<typeof buildShop>, meanwhile = async () => {}) {
  const json = jest.fn()
  const payment = {
    retrievePaymentSession: async (id: string) => ({
      id,
      provider_id: "pp_bsv_bsv",
      amount: 100,
      currency_code: "usd",
      data: { session_id: id },
      status: "pending",
    }),
    updatePaymentSession: async (input: any) => {
      const { data, status } = await shop.provider.updatePayment(input)

      await meanwhile()

      return { id: input.id, data, status }
    },
  }

  await POST(
    {
      params: { id: "payses_1" },
      scope: { resolve: (key: string) => (key === Modules.PAYMENT ? payment : undefined) },
    } as never,
    { json } as never
  )

  return json.mock.calls[0][0].payment_session
}

describe("POST /store/bsv/payment-sessions/:id", () => {
  afterEach(() => jest.restoreAllMocks())

  it("has the session written again when a payment was handled while Medusa stored the answer", async () => {
    const shop = buildShop()

    mockStore.current = shop.store

    const { address } = await shop.open()
    const { data } = await requote(shop, async () => {
      shop.chain[address] = [output("a1", 100_000, TIP - 5)]
      await shop.after(MINUTE)
      // The subscriber handled the event.
      const row = (await shop.store.getAddress(address))!

      await shop.store.updateAddress(address, { applied_seq: row.observed_seq })
    })

    // The answer stored last is the one from before the payment.
    expect(data.payment_status).toBe(0)

    const row = (await shop.store.getAddress(address))!

    expect(row.status).toBe("settled")
    expect(row.observed_seq).toBeGreaterThan(row.applied_seq)

    shop.announced.length = 0
    await shop.after(15_000)
    expect(shop.announced).toEqual([address])
  })

  it("announces nothing when nothing changed", async () => {
    const shop = buildShop()

    mockStore.current = shop.store

    const { address } = await shop.open()

    shop.clock.now += 11 * MINUTE
    await requote(shop)

    const row = (await shop.store.getAddress(address))!

    expect(row.observed_seq).toBe(row.applied_seq)
  })
})
