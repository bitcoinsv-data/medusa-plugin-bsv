import { model } from "@medusajs/framework/utils"

/**
 * Addresses skipped at issuance because their transaction history shows them
 * used. The address is the primary key. Nothing is written to this table now; it stays so no migration is needed.
 */
const BsvPaymentSkipped = model
  .define("bsv_payment_skipped", {
    id: model.text().primaryKey(),
    xpub_id: model.text(),
    derivation_index: model.number(),
    reported_by: model.text(),
  })
  .indexes([{ on: ["xpub_id", "derivation_index"] }])

export default BsvPaymentSkipped
