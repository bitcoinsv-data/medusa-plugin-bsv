import { Modules, PaymentActions } from "@medusajs/framework/utils"

import { MemoryStore } from "../../modules/bsv-payment/__tests__/memory-store"
import { addressAt, countOutput, row, seed } from "../../providers/bsv/core/__tests__/helpers"
import bsvPaymentObservedHandler from "../bsv-payment-observed"

const mockStore: { current?: MemoryStore } = {}

jest.mock("@medusajs/medusa/core-flows", () => ({
  completeCartWorkflowId: "complete-cart",
  processPaymentWorkflowId: "process-payment-workflow",
}))

jest.mock("../../providers/bsv/core/runtime", () => ({
  bindContainer: jest.fn(),
  sharedStore: () => mockStore.current,
}))

const buildContainer = (state: {
  action: PaymentActions
  sessionId?: string
  orders?: { order_id: string }[]
  fail?: boolean
  captured?: boolean
  /** Whether the capture is among the order's transactions, which it is with the capture by default. */
  transaction?: boolean
  /** Whether Medusa marked the payment as canceled. */
  paymentCanceled?: boolean
  /** Medusa's workflow ends well, and captured nothing. */
  swallows?: boolean
  /** Read when Medusa is asked, so a test can cancel the order meanwhile. */
  canceled?: boolean
}) => {
  const { action, sessionId = "payses_1", orders = [], fail = false } = state
  const paymentModule = {
    getWebhookActionAndData: jest.fn().mockResolvedValue({
      action,
      data: sessionId ? { session_id: sessionId, amount: 100 } : undefined,
    }),
  }
  const workflowEngine = {
    run: jest.fn(async (workflow: string) => {
      if (fail) {
        throw new Error("workflow failed")
      }

      if (workflow === "process-payment-workflow" && !state.swallows) {
        state.captured = state.transaction = true
      }
    }),
  }
  const query = {
    graph: jest.fn(async ({ entity }: { entity: string }) => {
      switch (entity) {
        case "payment_session":
          return { data: [{ id: sessionId, payment_collection_id: "paycol_1" }] }
        case "cart_payment_collection":
          return { data: [{ cart_id: "cart_1", payment_collection_id: "paycol_1" }] }
        case "order_cart":
          return { data: orders.map((order) => ({ ...order, cart_id: "cart_1" })) }
        case "order":
          return {
            data: orders.map(({ order_id }) => ({
              id: order_id,
              status: state.canceled ? "canceled" : "pending",
              canceled_at: state.canceled ? "2026-12-07T10:00:00Z" : null,
            })),
          }
        case "order_payment_collection":
          return { data: orders.map((order) => ({ ...order, payment_collection_id: "paycol_1" })) }
        case "payment":
          return {
            data: [
              {
                id: "pay_1",
                payment_collection_id: "paycol_1",
                captured_at: state.captured ? "2026-12-07T10:00:00Z" : null,
                canceled_at: state.paymentCanceled ? "2026-12-07T10:00:00Z" : null,
                captures: state.captured ? [{ id: "capt_1" }] : [],
              },
            ],
          }
        default:
          return { data: [] }
      }
    }),
  }

  const orderModule = {
    listOrderTransactions: jest.fn(async () =>
      state.captured && state.transaction !== false ? [{ reference: "capture", reference_id: "capt_1" }] : []
    ),
  }
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const eventBus = { emit: jest.fn(async () => undefined) }
  const container = {
    resolve: (key: string) =>
      ({
        [Modules.PAYMENT]: paymentModule,
        [Modules.WORKFLOW_ENGINE]: workflowEngine,
        [Modules.EVENT_BUS]: eventBus,
        [Modules.ORDER]: orderModule,
        logger,
        query,
      })[key],
  }

  return { container, paymentModule, workflowEngine, logger, eventBus }
}

const run = (container: unknown) =>
  bsvPaymentObservedHandler({
    event: {
      name: "bsv.payment_observed",
      data: { provider: "bsv_bsv", payload: { data: { address: addressAt(0) } } },
    },
    container,
  } as any)

describe("bsvPaymentObservedHandler", () => {
  beforeEach(async () => {
    mockStore.current = new MemoryStore()
    await seed(mockStore.current, row({ observed_seq: 3, applied_seq: 1 }))
  })

  const applied = async () => (await mockStore.current!.getAddress(addressAt(0)))!.applied_seq

  it("places the order as soon as a payment is seen", async () => {
    const { container, workflowEngine } = buildContainer({
      action: PaymentActions.PENDING_AUTHORIZATION,
    })

    await run(container)

    expect(workflowEngine.run).toHaveBeenCalledWith("complete-cart", {
      input: { id: "cart_1" },
    })
    expect(await applied()).toBe(3)
  })

  it("leaves an order that has already been placed alone", async () => {
    const { container, workflowEngine } = buildContainer({
      action: PaymentActions.PENDING_AUTHORIZATION,
      orders: [{ order_id: "order_1" }],
    })

    await run(container)

    expect(workflowEngine.run).not.toHaveBeenCalled()
    expect(await applied()).toBe(3)
  })

  it("hands a confirmed payment to Medusa's payment processing", async () => {
    const { container, workflowEngine } = buildContainer({
      action: PaymentActions.SUCCESSFUL,
    })

    await run(container)

    expect(workflowEngine.run).toHaveBeenCalledWith("process-payment-workflow", {
      input: {
        action: PaymentActions.SUCCESSFUL,
        data: { session_id: "payses_1", amount: 100 },
      },
    })
    expect(await applied()).toBe(3)
  })

  it("does not run Medusa's payment processing again for a payment that was already captured", async () => {
    const { container, workflowEngine } = buildContainer({
      action: PaymentActions.SUCCESSFUL,
      captured: true,
      orders: [{ order_id: "order_1" }],
    })

    await run(container)

    expect(workflowEngine.run).not.toHaveBeenCalled()
    expect(await applied()).toBe(3)
  })

  it("does not mark the address applied when Medusa's workflow ends well and captured nothing", async () => {
    const orders = [{ order_id: "order_1" }]
    const { container, logger } = buildContainer({ action: PaymentActions.SUCCESSFUL, orders, swallows: true })

    await expect(run(container)).rejects.toThrow("Payment authorization failed")
    expect(await applied()).toBe(1)
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining("Medusa would not complete its cart (Payment authorization failed)")
    )

    await run(buildContainer({ action: PaymentActions.SUCCESSFUL, orders }).container)
    expect(await applied()).toBe(3)
  })

  it("runs Medusa's payment processing again for a payment that was captured and is not on the order", async () => {
    const orders = [{ order_id: "order_1" }]
    const missing = buildContainer({ action: PaymentActions.SUCCESSFUL, captured: true, transaction: false, orders })

    await run(missing.container)
    expect(missing.workflowEngine.run).toHaveBeenCalledTimes(1)
    expect(missing.workflowEngine.run).toHaveBeenCalledWith("process-payment-workflow", expect.anything())
    expect(await applied()).toBe(3)
  })

  it("leaves a captured payment alone that Medusa marked as canceled: nothing can be captured on it", async () => {
    const { container, workflowEngine } = buildContainer({
      action: PaymentActions.SUCCESSFUL,
      captured: true,
      transaction: false,
      paymentCanceled: true,
      orders: [{ order_id: "order_1" }],
    })

    await run(container)
    expect(workflowEngine.run).not.toHaveBeenCalled()
    expect(await applied()).toBe(3)
  })

  it("places the order of a payment that was captured while the cart was refused, and keeps the address unapplied while it is refused again", async () => {
    const { container, workflowEngine } = buildContainer({
      action: PaymentActions.SUCCESSFUL,
      captured: true,
    })

    await run(container)

    expect(workflowEngine.run).toHaveBeenCalledWith("complete-cart", { input: { id: "cart_1" } })
    expect(await applied()).toBe(3)

    await mockStore.current!.updateAddress(addressAt(0), { applied_seq: 1 })
    const refused = buildContainer({ action: PaymentActions.SUCCESSFUL, captured: true, fail: true })

    await expect(run(refused.container)).rejects.toThrow(/workflow failed/)
    expect(await applied()).toBe(1)
  })

  it("does not mark the address applied when the workflow fails, so it is announced again", async () => {
    const { container } = buildContainer({ action: PaymentActions.SUCCESSFUL, fail: true })

    await expect(run(container)).rejects.toThrow(/workflow failed/)
    expect(await applied()).toBe(1)
  })

  it("raises the order-not-placed alert at the first failure, once over two failures", async () => {
    const first = buildContainer({ action: PaymentActions.PENDING_AUTHORIZATION, fail: true })
    const second = buildContainer({ action: PaymentActions.PENDING_AUTHORIZATION, fail: true })

    await mockStore.current!.updateAddress(addressAt(0), { txid: "tx1", session_id: "payses_1" })
    await expect(run(first.container)).rejects.toThrow(/workflow failed/)
    await expect(run(second.container)).rejects.toThrow(/workflow failed/)

    expect(first.logger.error).toHaveBeenCalledWith(
      "BSV: payment session payses_1 is paid in the wallet, but Medusa would not complete its cart (workflow failed). It needs attention: the buyer paid."
    )
    expect(second.logger.error).not.toHaveBeenCalled()
    expect(first.eventBus.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "bsv.payment.attention",
        data: expect.objectContaining({ kind: "order_not_placed", provider_id: "bsv_bsv", txid: "tx1" }),
      })
    )
    expect(await mockStore.current!.hasAlert(`order_not_placed:${addressAt(0)}:tx1`)).toBe(true)
  })

  it.each([
    ["the reason Medusa gives", { __isMedusaError: true, name: "Error", message: "Cart is empty" }, " (Cart is empty)"],
    ["no reason for a database error", { name: "DriverException", message: "insert into ..." }, ""],
  ])("tells %s", async (_, error, reason) => {
    const { container, workflowEngine, logger } = buildContainer({ action: PaymentActions.PENDING_AUTHORIZATION })

    await mockStore.current!.updateAddress(addressAt(0), { txid: "tx1", session_id: "payses_1" })
    // As a workflow throws it: a plain object.
    workflowEngine.run.mockRejectedValue(error)
    await expect(run(container)).rejects.toBe(error)

    expect(logger.error).toHaveBeenCalledWith(
      `BSV: payment session payses_1 is paid in the wallet, but Medusa would not complete its cart${reason}. It needs attention: the buyer paid.`
    )
  })

  it("marks only what was observed when it started as applied", async () => {
    const state = { action: PaymentActions.SUCCESSFUL, captured: false }
    const { container, workflowEngine } = buildContainer(state)

    workflowEngine.run.mockImplementation(async () => {
      state.captured = true
      // Another observation arrives while Medusa is working.
      await mockStore.current!.updateAddress(addressAt(0), { observed_seq: 4 })
    })

    await run(container)

    expect(await applied()).toBe(3)
  })

  it.each([PaymentActions.PENDING])("does nothing for %s but marks it applied", async (action) => {
    const { container, workflowEngine } = buildContainer({ action })

    await run(container)

    expect(workflowEngine.run).not.toHaveBeenCalled()
    expect(await applied()).toBe(3)
  })

  it("does nothing, and keeps announcing, for an address Medusa does not support", async () => {
    const { container, workflowEngine } = buildContainer({
      action: PaymentActions.NOT_SUPPORTED,
      sessionId: "",
    })

    await run(container)

    expect(workflowEngine.run).not.toHaveBeenCalled()
    expect(await applied()).toBe(1)
  })

  describe("an order the merchant canceled while its payment was on its way", () => {
    const orders = [{ order_id: "order_1" }]
    const settle = (paid_satoshis: number) =>
      mockStore.current!.updateAddress(addressAt(0), {
        status: "settled",
        settled_at: Date.now(),
        paid_satoshis,
        txid: "tx1",
        session_id: "payses_1",
      })
    const alerts = (eventBus: { emit: jest.Mock }) =>
      (eventBus.emit.mock.calls as unknown as [{ data: Record<string, unknown> }][]).map(
        ([event]) => event.data
      )

    beforeEach(async () => {
      await countOutput(mockStore.current!, addressAt(0), 100_000, 700, "tx1")
    })

    it("raises an alert when the payment confirms, and still records the payment in Medusa", async () => {
      await settle(100_000)

      const { container, workflowEngine, eventBus, logger } = buildContainer({
        action: PaymentActions.SUCCESSFUL,
        orders,
        canceled: true,
      })

      await run(container)
      await run(container)

      expect(alerts(eventBus)).toEqual([
        expect.objectContaining({
          kind: "canceled_order_paid",
          order_id: "order_1",
          satoshis: 100_000,
          txid: "tx1",
        }),
      ])
      expect(logger.error).toHaveBeenCalledTimes(1)
      expect(workflowEngine.run).toHaveBeenCalledWith("process-payment-workflow", expect.anything())
      expect(await applied()).toBe(3)
    })

    it("keeps the payment to be announced again when the alert could not be stored", async () => {
      await settle(100_000)

      const { container } = buildContainer({
        action: PaymentActions.SUCCESSFUL,
        orders,
        captured: true,
        canceled: true,
      })

      jest.spyOn(mockStore.current!, "claimAlert").mockRejectedValueOnce(new Error("deadlock detected"))
      await expect(run(container)).rejects.toThrow("Could not record a BSV payment alert: deadlock detected")
      expect(await applied()).toBe(1)

      await run(container)
      expect(await mockStore.current!.hasAlert(`canceled_order_paid:${addressAt(0)}:`)).toBe(true)
      expect(await applied()).toBe(3)
    })

    it("raises it when the order was canceled while Medusa recorded the payment", async () => {
      await settle(100_000)

      const state = { action: PaymentActions.SUCCESSFUL, orders, canceled: false }
      const { container, workflowEngine, eventBus } = buildContainer(state)

      workflowEngine.run.mockImplementation(async () => void Object.assign(state, { canceled: true, captured: true }))
      await run(container)

      expect(alerts(eventBus)).toEqual([
        expect.objectContaining({ kind: "canceled_order_paid", order_id: "order_1", txid: "tx1" }),
      ])
    })

    it("raises it for a part payment too, and again for the rest of it", async () => {
      await settle(60_000)

      const { container, eventBus } = buildContainer({
        action: PaymentActions.PENDING_AUTHORIZATION,
        orders,
        canceled: true,
      })

      await run(container)
      await countOutput(mockStore.current!, addressAt(0), 40_000, 701, "tx2")
      await settle(100_000)
      await run(container)

      expect(alerts(eventBus).map((alert) => [alert.kind, alert.txid])).toEqual([
        ["canceled_order_paid", "tx1"],
        ["canceled_order_paid", "tx2"],
      ])
    })

    it("says nothing while the payment is not confirmed, or when the order stands", async () => {
      const seen = buildContainer({
        action: PaymentActions.PENDING_AUTHORIZATION,
        orders,
        canceled: true,
      })

      await run(seen.container)
      await settle(100_000)

      const stands = buildContainer({ action: PaymentActions.SUCCESSFUL, orders })

      await run(stands.container)

      expect(seen.eventBus.emit).not.toHaveBeenCalled()
      expect(stands.eventBus.emit).not.toHaveBeenCalled()
    })
  })
})
