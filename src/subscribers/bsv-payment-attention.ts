import { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { Modules } from "@medusajs/framework/utils"

import { ALERT_EVENT } from "../providers/bsv/core/alerts"

/** What the `bsv.payment.attention` event carries. */
interface AttentionData {
  kind?: string
  message?: string
}

/**
 * Shows each BSV payment alert in the notifications of Medusa Admin, as
 * Medusa's own export workflow tells admins about a background problem: a
 * notification on the `feed` channel with the `admin-ui` template. An error
 * is left to Medusa's event bus, which logs it.
 */
export default async function bsvPaymentAttentionHandler({
  event,
  container,
}: SubscriberArgs<AttentionData>) {
  const notifications = container.resolve(Modules.NOTIFICATION)

  await notifications.createNotifications({
    to: "",
    channel: "feed",
    template: "admin-ui",
    data: {
      title: "BSV payment",
      description: event.data?.message ?? "",
    },
  })
}

export const config: SubscriberConfig = {
  event: ALERT_EVENT,
  context: {
    subscriberId: "bsv-payment-attention-handler",
  },
}
