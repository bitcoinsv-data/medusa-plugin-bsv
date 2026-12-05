import { model } from "@medusajs/framework/utils"

/**
 * The used-output ledger. The primary key is `txid:vout`, so one output is
 * recorded once and can pay only one order.
 */
const BsvPaymentOutput = model.define("bsv_payment_output", {
  id: model.text().primaryKey(),
  txid: model.text(),
  vout: model.number(),
  address: model.text(),
  satoshis: model.text(),
  block_height: model.number().nullable(),
  first_seen_at: model.dateTime(),
  reported_by: model.text(),
  kind: model.enum(["counted", "late", "before_issue", "rejected"]),
})

export default BsvPaymentOutput
