import { model } from "@medusajs/framework/utils"

/**
 * One counter per account key: the next address index to hand out. It only
 * moves forward.
 */
const BsvPaymentCounter = model.define("bsv_payment_counter", {
  id: model.text().primaryKey(),
  next_index: model.number().default(0),
})

export default BsvPaymentCounter
