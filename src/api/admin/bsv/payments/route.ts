import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

import { listPayments } from "../../../../providers/bsv/core/admin-list"
import { providerSettings } from "../../../../providers/bsv/core/admin-view"
import { bindContainer, sharedStore } from "../../../../providers/bsv/core/runtime"

/**
 * Every BSV address that received money, newest first, for the BSV payments
 * page in Admin: `?q=&status=all|complete|pending|cancelled|unusual&offset=&limit=`.
 * Only signed-in admin users with read access to payments can call it.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  bindContainer(req.scope)

  res.json(
    await listPayments(
      req.scope as never,
      sharedStore(),
      providerSettings(req.scope as never),
      (req.query ?? {}) as Record<string, unknown>
    )
  )
}
