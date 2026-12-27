import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { BsvStore } from "../../../modules/bsv-payment/store"
import { AppContainer, appContainer } from "./runtime"

/** The event on Medusa's event bus for every payment the merchant should look at. */
export const ALERT_EVENT = "bsv.payment.attention"

/** What a merchant is told about. */
export type AlertKind =
  /** Money arrived for a payment session that was deleted. */
  | "paid_session_deleted"
  /** Money is in, but Medusa did not place the order. */
  | "order_not_placed"
  /** Everything a canceled address received reaches its amount. */
  | "late_payment"
  /** A full payment did not confirm within the monitoring period. */
  | "failed_to_confirm"
  /** The network dropped a payment before it confirmed. */
  | "payment_dropped"
  /** A payment confirmed for an order that was canceled. */
  | "canceled_order_paid"

export interface Alert {
  kind: AlertKind
  address: string
  satoshis: number | null
  txid: string | null
  /** The payment session id, to find the cart and the order. */
  session_id?: string | null
  /** The line for the log. It holds no address and no satoshi count. */
  message: string
  /** Level of the log line. Defaults to `error`. */
  level?: "warn" | "error"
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
  /** The container that resolves the event bus. Defaults to the one the process has seen. */
  app?: () => AppContainer | undefined
  now?: () => number
}

/** What the window row `alert:<key>` holds: the alert and how sending it went. */
interface StoredValue {
  state: "pending" | "sent" | "failed"
  attempts: number
  next_at: number
  provider: string
  alert: Alert
  /** When it was raised: an alert raised again after it was cleared is another one. */
  raised_at?: number
  /** Whether the event went out. */
  event_sent?: boolean
  /** Whether the notification is in Medusa Admin. */
  notified?: boolean
  /** What an earlier try found: the payment session may be deleted since. */
  cart_id?: string | null
  order_id?: string | null
}

/**
 * Waits between tries after a failed send: 10 seconds, 1 minute, then 10
 * minutes six times. After the last
 * one the alert is marked failed.
 */
const RETRY_DELAYS_MS = [10_000, 60_000, ...Array(6).fill(600_000)]
/** From this try on, the event goes out without the cart and the order when they cannot be read. */
const WITHOUT_ORDER_FROM = 3

/** Key of one alert in the database: once per payment and kind. */
export function alertKey(alert: Pick<Alert, "kind" | "address" | "txid">): string {
  return `${alert.kind}:${alert.address}:${alert.txid ?? ""}`
}

/**
 * Tells the merchant about an unusual payment: a line in the log, an event
 * `bsv.payment.attention` on Medusa's event bus and a notification in Medusa
 * Admin. Raised once per payment and kind: the alert is stored in the
 * database first, and the log line is written once. The event and the
 * notification are sent at once when a container is there; what could not be
 * sent stays pending and the check job sends it again. Returns false when it
 * was raised before. It throws when the alert could not be stored, so that
 * the caller does not go on as if the merchant had been told.
 */
export async function raiseAlert(context: AlertContext, alert: Alert): Promise<boolean> {
  const { store, logger } = context
  const app = (context.app ?? appContainer)()
  const now = (context.now ?? Date.now)()
  const key = alertKey(alert)
  const log = (message: string) => (alert.level === "warn" ? logger.warn(message) : logger.error(message))
  const value: StoredValue = {
    state: "pending",
    attempts: 0,
    // While the first try runs here, the job leaves the alert alone until the first retry is due.
    next_at: app ? now + RETRY_DELAYS_MS[0] : now,
    provider: context.provider,
    alert,
    raised_at: now,
  }

  try {
    if (!(await store.claimAlert(key, JSON.stringify(value)))) {
      return false
    }
  } catch (error) {
    throw new Error(`Could not record a BSV payment alert: ${(error as Error).message}`)
  }

  log(alert.message)

  // Without a container the alert waits, pending, for the next job run.
  if (app) {
    await send(store, app, logger, key, value, now)
  }

  return true
}

/** Sends the alerts that are due again. Called by the check job after its checks. */
export async function deliverPendingAlerts(
  store: BsvStore,
  app: AppContainer,
  logger: Logger,
  now: number = Date.now()
): Promise<void> {
  let pending: { key: string; value: string }[]

  try {
    pending = await store.pendingAlerts()
  } catch (error) {
    logger.error(`Could not read the BSV payment alerts: ${(error as Error).message}`)

    return
  }

  for (const item of pending) {
    let value: StoredValue

    try {
      value = JSON.parse(item.value) as StoredValue
    } catch {
      continue
    }

    if (value.state === "pending" && value.next_at <= now) {
      await send(store, app, logger, item.key, value, now)
    }
  }
}

/** One try at sending what is left of an alert, and its outcome recorded. */
async function send(
  store: BsvStore,
  app: AppContainer,
  logger: Logger,
  key: string,
  value: StoredValue,
  now: number
): Promise<void> {
  const attempts = value.attempts + 1
  const next: StoredValue = { ...value, attempts }

  if (!next.notified) {
    try {
      await notify(app, key, value)
      next.notified = true
    } catch (error) {
      logger.warn(`Failed to send notification: ${(error as Error).message}`)
    }
  }

  if (!next.event_sent) {
    try {
      Object.assign(next, await links(app, next))
      await emit(app, next)
      next.event_sent = true
    } catch (error) {
      logger.warn(`Could not send the ${ALERT_EVENT} event: ${(error as Error).message}`)
    }
  }

  if (next.notified && next.event_sent) {
    next.state = "sent"
  } else if (attempts > RETRY_DELAYS_MS.length) {
    next.state = "failed"
  } else {
    next.next_at = now + RETRY_DELAYS_MS[attempts - 1]
  }

  try {
    await store.markAlert(key, JSON.stringify(next))
  } catch (error) {
    logger.error(`Could not record a BSV payment alert: ${(error as Error).message}`)
  }
}

/**
 * Shows an alert in the notifications of Medusa Admin, as Medusa's own export
 * workflow tells admins about a background problem: a notification on the
 * `feed` channel with the `admin-ui` template. Medusa writes only one
 * notification per idempotency key, so another try never shows it twice.
 */
async function notify(app: AppContainer, key: string, value: StoredValue): Promise<void> {
  const notifications = app.resolve(Modules.NOTIFICATION) as {
    createNotifications(data: Record<string, unknown>): Promise<unknown>
  }

  await notifications.createNotifications({
    to: "",
    channel: "feed",
    template: "admin-ui",
    idempotency_key: `${ALERT_EVENT}:${key}:${value.raised_at ?? ""}`,
    data: {
      title: "BSV payment",
      description: value.alert.message,
    },
  })
}

/** The cart and the order an alert is about, now or at an earlier try. */
async function links(
  app: AppContainer,
  value: StoredValue
): Promise<{ cart_id: string | null; order_id: string | null }> {
  const found = await lookUp(app, value.alert.session_id).catch((error) => {
    // An order that cannot be read is not the same as no order.
    if (value.attempts < WITHOUT_ORDER_FROM) {
      throw error
    }

    return undefined
  })

  return {
    cart_id: found?.cart_id ?? value.cart_id ?? null,
    order_id: found?.order_id ?? value.order_id ?? null,
  }
}

/** Sends an alert's event. */
async function emit(app: AppContainer, value: StoredValue): Promise<void> {
  const { alert } = value
  const bus = app.resolve(Modules.EVENT_BUS) as {
    emit(message: { name: string; data: unknown }): Promise<void>
  }

  await bus.emit({
    name: ALERT_EVENT,
    data: {
      provider_id: value.provider,
      kind: alert.kind,
      address: alert.address,
      satoshis: alert.satoshis,
      txid: alert.txid,
      cart_id: value.cart_id ?? null,
      order_id: value.order_id ?? null,
      message: alert.message,
    },
  })
}

interface Query {
  graph(input: Record<string, unknown>): Promise<{ data: Record<string, any>[] }>
}

/** The cart and the order of a payment session, when there are any. Throws when they cannot be read. */
async function lookUp(
  app: AppContainer,
  sessionId: string | null | undefined
): Promise<{ cart_id: string | null; order_id: string | null }> {
  const none = { cart_id: null, order_id: null }

  if (!sessionId) {
    return none
  }

  const query = app.resolve(ContainerRegistrationKeys.QUERY) as Query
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
}

/** The order of a payment session, as the BSV payments list in Admin links it. */
export interface OrderLink {
  order_id: string
  display_id: number | null
}

/**
 * The orders of many payment sessions, found in batched calls on the chain
 * `lookUp` walks: payment session, payment collection, cart, order.
 */
export async function orderLinks(
  app: AppContainer,
  sessionIds: string[]
): Promise<Map<string, OrderLink>> {
  const links = new Map<string, OrderLink>()
  const ids = [...new Set(sessionIds.filter(Boolean))]

  if (!ids.length) {
    return links
  }

  const query = app.resolve(ContainerRegistrationKeys.QUERY) as Query
  const { data: sessions } = await query.graph({
    entity: "payment_session",
    fields: ["id", "payment_collection_id"],
    filters: { id: ids },
  })
  const collections = [...new Set(sessions.map((item) => item.payment_collection_id).filter(Boolean))]

  if (!collections.length) {
    return links
  }

  const { data: carts } = await query.graph({
    entity: "cart_payment_collection",
    fields: ["cart_id", "payment_collection_id"],
    filters: { payment_collection_id: collections },
  })
  const cartIds = [...new Set(carts.map((item) => item.cart_id).filter(Boolean))]

  if (!cartIds.length) {
    return links
  }

  const { data: orderCarts } = await query.graph({
    entity: "order_cart",
    fields: ["order_id", "cart_id"],
    filters: { cart_id: cartIds },
  })
  const orderIds = [...new Set(orderCarts.map((item) => item.order_id).filter(Boolean))]
  const { data: orders } = orderIds.length
    ? await query.graph({ entity: "order", fields: ["id", "display_id"], filters: { id: orderIds } })
    : { data: [] as Record<string, any>[] }

  for (const session of sessions) {
    const cart = carts.find((item) => item.payment_collection_id === session.payment_collection_id)
    const orderId = orderCarts.find((item) => item.cart_id === cart?.cart_id)?.order_id

    if (orderId) {
      const order = orders.find((item) => item.id === orderId)

      links.set(session.id, { order_id: orderId, display_id: order?.display_id ?? null })
    }
  }

  return links
}

/** The payment sessions of the order with this number, walking the same chain the other way. */
export async function sessionsOfOrder(app: AppContainer, displayId: number): Promise<string[]> {
  const query = app.resolve(ContainerRegistrationKeys.QUERY) as Query
  const { data: orders } = await query.graph({
    entity: "order",
    fields: ["id"],
    filters: { display_id: displayId },
  })
  const orderIds = orders.map((item) => item.id).filter(Boolean)

  if (!orderIds.length) {
    return []
  }

  const { data: orderCarts } = await query.graph({
    entity: "order_cart",
    fields: ["cart_id"],
    filters: { order_id: orderIds },
  })
  const cartIds = orderCarts.map((item) => item.cart_id).filter(Boolean)

  if (!cartIds.length) {
    return []
  }

  const { data: carts } = await query.graph({
    entity: "cart_payment_collection",
    fields: ["payment_collection_id"],
    filters: { cart_id: cartIds },
  })
  const collections = carts.map((item) => item.payment_collection_id).filter(Boolean)

  if (!collections.length) {
    return []
  }

  const { data: sessions } = await query.graph({
    entity: "payment_session",
    fields: ["id"],
    filters: { payment_collection_id: collections },
  })

  return sessions.map((item) => item.id).filter(Boolean)
}
