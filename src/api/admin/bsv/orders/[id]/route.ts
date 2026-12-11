import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import {
  adminOrderView,
  OrderSession,
  providerSettings,
} from "../../../../../providers/bsv/core/admin-view"
import { bindContainer, sharedStore } from "../../../../../providers/bsv/core/runtime"

/**
 * The BSV payment sessions of an order, with the lists the order page in
 * Admin shows: every output of each address, counted and set aside, and the
 * monitoring date of each address from its provider's options. Only
 * signed-in admin users can call it.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  bindContainer(req.scope)

  const query = req.scope.resolve(ContainerRegistrationKeys.QUERY)
  const { data: orders } = await query.graph({
    entity: "order",
    fields: [
      "id",
      "payment_collections.payment_sessions.provider_id",
      "payment_collections.payment_sessions.data",
    ],
    filters: { id: req.params.id },
  })
  const sessions: OrderSession[] = (orders[0]?.payment_collections ?? []).flatMap(
    (collection: { payment_sessions?: OrderSession[] } | null) =>
      collection?.payment_sessions ?? []
  )

  res.json({
    sessions: await adminOrderView(sharedStore(), sessions, providerSettings(req.scope as never)),
  })
}
