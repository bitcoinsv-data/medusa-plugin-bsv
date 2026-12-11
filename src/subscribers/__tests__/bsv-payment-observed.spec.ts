import { Modules, PaymentActions } from "@medusajs/framework/utils"

import { MemoryStore } from "../../modules/bsv-payment/__tests__/memory-store"
import { addressAt, row, seed } from "../../providers/bsv/core/__tests__/helpers"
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

const buildContainer = ({
  action,
  sessionId = "payses_1",
  orders = [] as { order_id: string }[],
  fail = false,
  captured = false,
}: {
  action: PaymentActions
  sessionId?: string
  orders?: { order_id: string }[]
  fail?: boolean
  captured?: boolean
}) => {
  const paymentModule = {
    getWebhookActionAndData: jest.fn().mockResolvedValue({
      action,
      data: sessionId ? { session_id: sessionId, amount: 100 } : undefined,
    }),
  }
  const workflowEngine = {
    run: jest.fn(async () => {
      if (fail) {
        throw new Error("workflow failed")
      }
    }),
  }
  const query = {
    graph: jest.fn(async ({ entity }: { entity: string }) => {
      switch (entity) {
        case "payment_session":
          return { data: [{ payment_collection_id: "paycol_1" }] }
        case "cart_payment_collection":
          return { data: [{ cart_id: "cart_1" }] }
        case "order_cart":
          return { data: orders }
        case "payment":
          return { data: captured ? [{ id: "pay_1", captured_at: "2026-12-07T10:00:00Z" }] : [{ id: "pay_1", captured_at: null }] }
        default:
          return { data: [] }
      }
    }),
  }

  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const eventBus = { emit: jest.fn(async () => undefined) }
  const container = {
    resolve: (key: string) =>
      ({
        [Modules.PAYMENT]: paymentModule,
        [Modules.WORKFLOW_ENGINE]: workflowEngine,
        [Modules.EVENT_BUS]: eventBus,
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

  it("marks only what was observed when it started as applied", async () => {
    const { container, workflowEngine } = buildContainer({ action: PaymentActions.SUCCESSFUL })

    workflowEngine.run.mockImplementation(async () => {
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
})
