import { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import {
  IPaymentModuleService,
  ProviderWebhookPayload,
} from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  Modules,
  PaymentActions,
} from "@medusajs/framework/utils"
import {
  completeCartWorkflowId,
  processPaymentWorkflowId,
} from "@medusajs/medusa/core-flows"

import {
  bindContainer,
  clearPlaceFailure,
  recordPlaceFailure,
  sharedStore,
} from "../providers/bsv/core/runtime"

/** Emitted by the plugin's check job instead of Medusa's webhook event. */
export const BSV_PAYMENT_EVENT = "bsv.payment_observed"

/**
 * Same as Medusa's payment webhook subscriber, except that an unconfirmed
 * payment already places the order (unpaid). The confirming run then
 * captures the payment on that order. Once Medusa has done what the payment
 * asked for, the address is marked as applied; until then the check job
 * announces it again.
 */
export default async function bsvPaymentObservedHandler({
  event,
  container,
}: SubscriberArgs<ProviderWebhookPayload>) {
  bindContainer(container as never)

  const paymentModule = container.resolve<IPaymentModuleService>(Modules.PAYMENT)
  const address = (event.data?.payload?.data as { address?: string } | undefined)
    ?.address
  // What had been observed when we started: anything newer stays unapplied.
  const store = address ? sharedStore() : undefined
  const observed = address ? (await store!.getAddress(address))?.observed_seq : undefined

  const processed = await paymentModule.getWebhookActionAndData(event.data)
  const sessionId = processed.data?.session_id

  try {
    await placeOrder(container, processed, sessionId)
  } catch (error) {
    // The reason is kept for the line that says an order was not placed.
    if (address) {
      recordPlaceFailure(address, error)
    }

    throw error
  }

  if (address) {
    clearPlaceFailure(address)
  }

  if (address && observed !== undefined && sessionId) {
    const row = await store!.getAddress(address)

    if (row && observed > row.applied_seq) {
      await store!.updateAddress(address, { applied_seq: observed })
    }
  }
}

/** What Medusa does for the payment: place the order, or capture the payment. */
async function placeOrder(
  container: SubscriberArgs["container"],
  processed: Awaited<ReturnType<IPaymentModuleService["getWebhookActionAndData"]>>,
  sessionId: string | undefined
): Promise<void> {
  const workflowEngine = container.resolve(Modules.WORKFLOW_ENGINE)

  if (sessionId) {
    switch (processed.action) {
      case PaymentActions.SUCCESSFUL:
        // A payment Medusa already captured needs nothing more: running the
        // workflow again would only send `payment.captured` a second time (for
        // example when a payment turns invalid, or is cleared) and hold the cart lock.
        if (await alreadyCaptured(container, sessionId)) {
          // The cart may still have no order when Medusa refused it the first time.
          const openCart = await findOpenCart(container, sessionId)

          if (openCart) {
            await workflowEngine.run(completeCartWorkflowId, {
              input: { id: openCart },
            })
          }

          break
        }

        await workflowEngine.run(processPaymentWorkflowId, { input: processed })
        break
      case PaymentActions.AUTHORIZED:
        await workflowEngine.run(processPaymentWorkflowId, { input: processed })
        break
      case PaymentActions.PENDING_AUTHORIZATION: {
        const cartId = await findOpenCart(container, sessionId)

        if (cartId) {
          await workflowEngine.run(completeCartWorkflowId, {
            input: { id: cartId },
          })
        }
        break
      }
      default:
        break
    }
  }
}

/** Whether Medusa's payment for the session exists and was captured. */
async function alreadyCaptured(
  container: SubscriberArgs["container"],
  sessionId: string
): Promise<boolean> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: payments } = await query.graph({
    entity: "payment",
    fields: ["id", "captured_at"],
    filters: { payment_session_id: sessionId },
  })

  return Boolean(payments[0]?.captured_at)
}

/** The session's cart, or nothing if it already has an order. */
async function findOpenCart(
  container: SubscriberArgs["container"],
  sessionId: string
): Promise<string | undefined> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)

  const { data: sessions } = await query.graph({
    entity: "payment_session",
    fields: ["payment_collection_id"],
    filters: { id: sessionId },
  })
  const paymentCollectionId = sessions[0]?.payment_collection_id

  if (!paymentCollectionId) {
    return
  }

  const { data: carts } = await query.graph({
    entity: "cart_payment_collection",
    fields: ["cart_id"],
    filters: { payment_collection_id: paymentCollectionId },
  })
  const cartId = carts[0]?.cart_id

  if (!cartId) {
    return
  }

  const { data: orders } = await query.graph({
    entity: "order_cart",
    fields: ["order_id"],
    filters: { cart_id: cartId },
  })

  return orders.length ? undefined : cartId
}

export const config: SubscriberConfig = {
  event: BSV_PAYMENT_EVENT,
  context: {
    subscriberId: "bsv-payment-observed-handler",
  },
}
