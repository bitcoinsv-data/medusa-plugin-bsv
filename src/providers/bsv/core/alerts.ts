import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { BsvStore } from "../../../modules/bsv-payment/store"
import { AppContainer, appContainer } from "./runtime"

/** The event on Medusa's event bus for every payment the merchant should look at. */
export const ALERT_EVENT = "bsv.payment.attention"

/** What a merchant is told about. */
export type AlertKind =
  /** A captured payment's transaction is no longer on the chain. */
  | "invalid"
  /** Money arrived for a payment session that was deleted. */
  | "paid_session_deleted"
  /** Money is in, but Medusa did not place the order. */
  | "order_not_placed"
  /** Money arrived on an address already settled or canceled. */
  | "late_payment"
  /** More than the order total was paid. */
  | "overpaid"

export interface Alert {
  kind: AlertKind
  address: string
  satoshis: number | null
  txid: string | null
  /** The payment session id, to find the cart and the order. */
  session_id?: string | null
  /** The line for the log and the admin notification. */
  message: string
}

interface Logger {
  error(message: string): void
  warn(message: string): void
}

export interface AlertContext {
  /** Name of the provider in Medusa, for example `bsv_bsv`. */
  provider: string
  store: BsvStore
  logger: Logger
  /** The container that resolves the event bus and the notification module. Defaults to the one the process has seen. */
  app?: () => AppContainer | undefined
}

/** Key of one alert in the database: once per payment and kind. */
export function alertKey(alert: Pick<Alert, "kind" | "address" | "txid">): string {
  return `${alert.kind}:${alert.address}:${alert.txid ?? ""}`
}

/**
 * Tells the merchant about an unusual payment: a line in the log, an event
 * `bsv.payment.attention` on Medusa's event bus, and a notification in the
 * admin feed when the Notification Module and a feed provider are there.
 * Raised once per payment and kind (claimed in the database, so a restart
 * does not repeat it) once a container is there to deliver it. Returns false
 * when it was raised before. It never
 * throws: the payment check must go on when an alert cannot be delivered.
 */
export async function raiseAlert(context: AlertContext, alert: Alert): Promise<boolean> {
  const { store, logger } = context
  const app = (context.app ?? appContainer)()

  // Without a container nothing but the log can go out. The alert is not
  // claimed then, so the next time this payment comes up it is raised in full.
  if (!app) {
    logger.error(alert.message)

    return true
  }

  try {
    if (!(await store.claimAlert(alertKey(alert)))) {
      return false
    }
  } catch (error) {
    logger.error(`Could not record a BSV payment alert: ${(error as Error).message}`)
  }

  logger.error(alert.message)

  const { cart_id, order_id } = await lookUp(app, alert.session_id)

  try {
    const bus = app.resolve(Modules.EVENT_BUS) as {
      emit(message: { name: string; data: unknown }): Promise<void>
    }

    await bus.emit({
      name: ALERT_EVENT,
      data: {
        provider_id: context.provider,
        kind: alert.kind,
        address: alert.address,
        satoshis: alert.satoshis,
        txid: alert.txid,
        cart_id,
        order_id,
      },
    })
  } catch (error) {
    logger.warn(`Could not send the ${ALERT_EVENT} event: ${(error as Error).message}`)
  }

  await notify(app, alert, order_id, logger)

  return true
}

/** The admin feed. A store without the Notification Module or a feed provider just goes without it. */
async function notify(
  app: AppContainer,
  alert: Alert,
  orderId: string | null,
  logger: Logger
): Promise<void> {
  try {
    const notifications = app.resolve(Modules.NOTIFICATION) as {
      createNotifications(input: Record<string, unknown>): Promise<unknown>
    }

    await notifications.createNotifications({
      to: "",
      channel: "feed",
      template: "admin-ui",
      data: { title: "BSV payment needs attention", description: alert.message },
      trigger_type: ALERT_EVENT,
      resource_id: orderId ?? undefined,
      resource_type: orderId ? "order" : undefined,
    })
  } catch (error) {
    // Not configured, or no provider for the feed channel: the log and the event still went out.
    logger.warn(`The BSV payment alert was not added to the admin feed: ${(error as Error).message}`)
  }
}

/** The cart and the order of a payment session, when they can be found. */
async function lookUp(
  app: AppContainer,
  sessionId: string | null | undefined
): Promise<{ cart_id: string | null; order_id: string | null }> {
  const none = { cart_id: null, order_id: null }

  if (!sessionId) {
    return none
  }

  try {
    const query = app.resolve(ContainerRegistrationKeys.QUERY) as {
      graph(input: Record<string, unknown>): Promise<{ data: Record<string, any>[] }>
    }
    const { data: sessions } = await query.graph({
      entity: "payment_session",
      fields: ["payment_collection_id"],
      filters: { id: sessionId },
    })
    const collection = sessions[0]?.payment_collection_id

    if (!collection) {
      return none
    }

    const { data: carts } = await query.graph({
      entity: "cart_payment_collection",
      fields: ["cart_id"],
      filters: { payment_collection_id: collection },
    })
    const cartId: string | null = carts[0]?.cart_id ?? null

    if (!cartId) {
      return none
    }

    const { data: orders } = await query.graph({
      entity: "order_cart",
      fields: ["order_id"],
      filters: { cart_id: cartId },
    })

    return { cart_id: cartId, order_id: orders[0]?.order_id ?? null }
  } catch {
    return none
  }
}
