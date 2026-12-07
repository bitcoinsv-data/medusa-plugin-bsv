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

  const container = {
    resolve: (key: string) =>
      ({
        [Modules.PAYMENT]: paymentModule,
        [Modules.WORKFLOW_ENGINE]: workflowEngine,
        query,
      })[key],
  }

  return { container, paymentModule, workflowEngine }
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
    })

    await run(container)

    expect(workflowEngine.run).not.toHaveBeenCalled()
    expect(await applied()).toBe(3)
  })

  it("does not mark the address applied when the workflow fails, so it is announced again", async () => {
    const { container } = buildContainer({ action: PaymentActions.SUCCESSFUL, fail: true })

    await expect(run(container)).rejects.toThrow(/workflow failed/)
    expect(await applied()).toBe(1)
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
