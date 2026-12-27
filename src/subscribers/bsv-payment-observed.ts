import { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import {
  IOrderModuleService,
  IPaymentModuleService,
  ProviderWebhookPayload,
} from "@medusajs/framework/types"
import {
  ContainerRegistrationKeys,
  MedusaError,
  Modules,
  PaymentActions,
} from "@medusajs/framework/utils"
import {
  completeCartWorkflowId,
  processPaymentWorkflowId,
} from "@medusajs/medusa/core-flows"

import { orderLinks, raiseAlert } from "../providers/bsv/core/alerts"
import { bindContainer, sharedStore } from "../providers/bsv/core/runtime"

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

  const telling = async () => {
    if (address && sessionId) {
      await tellIfCanceled(container, event.data?.provider, address, sessionId)
    }
  }

  await telling()

  try {
    await placeOrder(container, processed, sessionId)
  } catch (error) {
    if (address) {
      // The merchant is told at the first failure; the job keeps trying.
      await orderNotPlaced(container, event.data?.provider, address, error)
    }

    throw error
  }

  // Again, for an order canceled while Medusa recorded the payment.
  await telling()

  if (address && observed !== undefined && sessionId) {
    const row = await store!.getAddress(address)

    if (row && observed > row.applied_seq) {
      await store!.updateAddress(address, { applied_seq: observed })
    }
  }
}

/**
 * Raises the `canceled_order_paid` alert when a payment confirmed for an
 * order that was canceled, once per payment. Medusa tells no payment provider
 * about an order canceled before its payment was captured, and it records the
 * payment on the canceled order.
 */
async function tellIfCanceled(
  container: SubscriberArgs["container"],
  provider: string | undefined,
  address: string,
  sessionId: string
): Promise<void> {
  const store = sharedStore()
  const row = await store.getAddress(address)

  if (row?.status !== "settled") {
    return
  }

  const orderId = (await orderLinks(container as never, [sessionId])).get(sessionId)?.order_id

  if (!orderId) {
    return
  }

  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: orders } = await query.graph({
    entity: "order",
    fields: ["id", "status", "canceled_at"],
    filters: { id: orderId },
  })

  if (orders[0]?.status !== "canceled" && !orders[0]?.canceled_at) {
    return
  }

  // The last payment that counted names the alert, so the rest of a short payment raises it again.
  const counted = (await store.listOutputs([address])).filter((output) => output.kind === "counted")
  const txid = counted[counted.length - 1]?.txid ?? row.txid

  await raiseAlert(
    {
      provider: provider ?? "bsv_bsv",
      store,
      logger: container.resolve(ContainerRegistrationKeys.LOGGER),
      app: () => container as never,
    },
    {
      kind: "canceled_order_paid",
      address,
      satoshis: row.paid_satoshis,
      txid,
      session_id: sessionId,
      message: `BSV payment session ${sessionId}: a payment for a canceled order was received (txid ${txid}). The money is in your wallet. Refund the customer from your wallet, or fulfill the order another way.`,
    }
  )
}

/** Raises the `order_not_placed` alert, once per payment. Never throws. */
async function orderNotPlaced(
  container: SubscriberArgs["container"],
  provider: string | undefined,
  address: string,
  error: unknown
): Promise<void> {
  try {
    const store = sharedStore()
    const row = await store.getAddress(address)

    if (!row) {
      return
    }

    const session = row.session_id ?? row.idempotency_key ?? ""
    // A workflow hands its errors over as plain objects. The message of a
    // database error is the whole statement, which is not for Medusa Admin.
    const reason =
      error instanceof Error || MedusaError.isMedusaError(error) ? (error as Error).message : ""

    await raiseAlert(
      {
        provider: provider ?? "bsv_bsv",
        store,
        logger: container.resolve(ContainerRegistrationKeys.LOGGER),
        app: () => container as never,
      },
      {
        kind: "order_not_placed",
        address,
        satoshis: row.paid_satoshis || null,
        txid: row.txid,
        session_id: row.session_id ?? row.idempotency_key,
        message: `BSV: payment session ${session} is paid in the wallet, but Medusa would not complete its cart${reason ? ` (${reason})` : ""}. It needs attention: the buyer paid.`,
      }
    )
  } catch {
    // The failure itself is what matters: it goes back to the event bus.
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
      case PaymentActions.SUCCESSFUL: {
        // A payment Medusa already recorded needs nothing more: running the
        // workflow again would only send `payment.captured` a second time and
        // hold the cart lock.
        if (!(await alreadyRecorded(container, sessionId))) {
          await workflowEngine.run(processPaymentWorkflowId, { input: processed })

          // The workflow only logs an error of the database while it
          // authorizes the session, and ends as if all went well.
          if (!(await alreadyRecorded(container, sessionId))) {
            throw new MedusaError(
              MedusaError.Types.PAYMENT_AUTHORIZATION_ERROR,
              "Payment authorization failed"
            )
          }
        }

        // The cart may still have no order when Medusa refused it the first time.
        const openCart = await findOpenCart(container, sessionId)

        if (openCart) {
          await workflowEngine.run(completeCartWorkflowId, {
            input: { id: openCart },
          })
        }

        break
      }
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

/**
 * Whether Medusa's payment for the session was captured and, when there is an
 * order, the capture is among the order's transactions. Medusa writes them
 * one after the other, so the second can be missing.
 */
async function alreadyRecorded(
  container: SubscriberArgs["container"],
  sessionId: string
): Promise<boolean> {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: payments } = await query.graph({
    entity: "payment",
    fields: ["id", "captured_at", "canceled_at", "payment_collection_id", "captures.id"],
    filters: { payment_session_id: sessionId },
  })
  const payment = payments[0]

  if (!payment?.captured_at) {
    return false
  }

  // Medusa captures nothing on a canceled payment.
  if (payment.canceled_at) {
    return true
  }

  const { data: links } = await query.graph({
    entity: "order_payment_collection",
    fields: ["order_id"],
    filters: { payment_collection_id: payment.payment_collection_id },
  })
  const orderId = links[0]?.order_id

  if (!orderId) {
    return true
  }

  const captures = (payment.captures ?? []).flatMap((capture) => (capture ? [capture.id] : []))
  const orderModule = container.resolve<IOrderModuleService>(Modules.ORDER)
  const transactions = await orderModule.listOrderTransactions({
    order_id: orderId,
    reference: "capture",
    reference_id: captures,
  })

  return captures.every((id) => transactions.some((item) => item.reference_id === id))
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
