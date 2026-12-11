import { model } from "@medusajs/framework/utils"

/**
 * Small shared state kept in the database so every process sees it: request
 * windows of the data services, cooldowns, the job lease and the chain tip.
 */
const BsvPaymentWindow = model.define("bsv_payment_window", {
  id: model.text().primaryKey(),
  used: model.number().default(0),
  until: model.dateTime().nullable(),
  value: model.text().nullable(),
})

export default BsvPaymentWindow
