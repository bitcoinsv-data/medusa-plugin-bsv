import { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { IPaymentModuleService } from "@medusajs/framework/types"
import { MedusaError, Modules } from "@medusajs/framework/utils"

import { bindContainer } from "../../../../../providers/bsv/core/runtime"

/**
 * Re-quotes the BSV amount of a payment session.
 *
 * The storefront calls this when the price lock runs out. Medusa's own
 * endpoint for payment sessions replaces the session, which hands the
 * customer a new address; this one runs the provider's `updatePayment`,
 * which keeps the address and only re-quotes the amount once the lock has
 * expired with nothing received, or hands out an address for the remainder
 * of a settled part payment. The request body is ignored. A new quote reads
 * the price (cached for a minute), and an address for a remainder gets the
 * same history check as any new address.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const { id } = req.params

  bindContainer(req.scope)

  const paymentModule = req.scope.resolve<IPaymentModuleService>(
    Modules.PAYMENT
  )

  const session = await paymentModule.retrievePaymentSession(id, {
    select: ["id", "provider_id", "amount", "currency_code", "data", "status"],
  })

  if (!session.provider_id.startsWith("pp_bsv_")) {
    throw new MedusaError(
      MedusaError.Types.NOT_FOUND,
      `Payment session ${id} is not a BSV session`
    )
  }

  const updated = await paymentModule.updatePaymentSession({
    id: session.id,
    amount: session.amount,
    currency_code: session.currency_code,
    data: session.data ?? {},
  })

  res.json({
    payment_session: {
      id: updated.id,
      status: updated.status,
      data: updated.data,
    },
  })
}
