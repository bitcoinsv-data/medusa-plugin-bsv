import { model } from "@medusajs/framework/utils"

/**
 * One row per address handed out: its quote, its state and when it is next
 * checked. The address is the primary key, so an address exists once.
 */
const BsvPaymentAddress = model
  .define("bsv_payment_address", {
    id: model.text().primaryKey(),
    xpub_id: model.text(),
    derivation_index: model.number(),
    idempotency_key: model.text().nullable(),
    sequence_no: model.number().default(0),
    session_id: model.text().nullable(),
    issued_at: model.dateTime(),
    issued_height: model.number().nullable(),

    // Money is kept as text so no precision is lost, and read back as a number.
    fiat_amount: model.text(),
    currency_code: model.text(),
    bsv_price: model.text(),
    price_source: model.text().nullable(),
    price_time: model.dateTime().nullable(),
    expected_satoshis: model.text(),
    price_locked_until: model.dateTime(),
    quote_version: model.number().default(0),

    status: model.enum(["new", "in_progress", "settled", "canceled"]).default("new"),
    settled_at: model.dateTime().nullable(),
    canceled_at: model.dateTime().nullable(),
    captured_at: model.dateTime().nullable(),
    paid_satoshis: model.text().default("0"),
    paid_fiat: model.text().default("0"),
    confirmations: model.number().default(0),
    txid: model.text().nullable(),

    next_check_at: model.dateTime(),
    watch_until: model.dateTime(),
    last_checked_at: model.dateTime().nullable(),
    observed_seq: model.number().default(0),
    applied_seq: model.number().default(0),
    last_emitted_at: model.dateTime().nullable(),
    observed_at: model.dateTime().nullable(),
    requote_pending: model.boolean().default(false),

    // Columns of the watch after capture of 1.0.1 to 2.0.0, kept so that no
    // migration is needed. Nothing reads or writes them.
    last_watch_at: model.dateTime().nullable(),
    watch_done_at: model.dateTime().nullable(),
    missing_reads: model.number().default(0),
    invalid_at: model.dateTime().nullable(),
  })
  .indexes([
    { on: ["xpub_id", "derivation_index"], unique: true },
    { on: ["next_check_at"] },
    { on: ["idempotency_key", "sequence_no"], unique: true },
  ])

export default BsvPaymentAddress
