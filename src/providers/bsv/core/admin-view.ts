import { AddressRow, BsvStore, OutputRow } from "../../../modules/bsv-payment/store"
import {
  BsvAdminPayment,
  BsvAdminSession,
  BsvOutputRef,
  BsvPaymentData,
  BsvPaymentStatus,
} from "../types"
import { outputConfirmations, tipWindowId } from "./ledger"

const BSV_PROVIDER_PREFIX = "pp_bsv_"

/** A payment session of an order, as Medusa's payment module holds it. */
export interface OrderSession {
  provider_id: string
  data?: Record<string, unknown> | null
}

/**
 * What the order page in Admin shows for the BSV payment sessions of an
 * order. The totals and flags come from the data the provider keeps on each
 * session; the lists of outputs are read from the plugin's tables, because
 * they are not part of the session data a storefront sees. A session the
 * customer never paid into is left out.
 */
export async function adminOrderView(
  store: BsvStore,
  sessions: OrderSession[]
): Promise<BsvAdminSession[]> {
  const view: BsvAdminSession[] = []

  for (const session of sessions) {
    const data = session.data as Partial<BsvPaymentData> | null | undefined

    if (!session.provider_id.startsWith(BSV_PROVIDER_PREFIX) || !data?.session_id) {
      continue
    }

    const rows = await store.listByKey(data.session_id)

    if (!rows.length) {
      continue
    }

    const outputs = await store.listOutputs(rows.map((row) => row.id))
    const payments: BsvAdminPayment[] = []

    for (const row of rows) {
      const tipRow = await store.getWindow(tipWindowId(row.xpub_id))
      const tip = tipRow?.value ? Number(tipRow.value.split(":")[0]) : null

      payments.push(paymentView(row, outputs, tip))
    }

    const late = payments.flatMap((payment) => payment.late_outputs)
    const touched = payments.some((payment) => payment.payment_status !== BsvPaymentStatus.NEW) || late.length > 0

    if (!touched) {
      continue
    }

    view.push({
      session_id: data.session_id,
      fiat_amount: data.fiat_amount ?? 0,
      currency_code: data.currency_code ?? rows[rows.length - 1].currency_code,
      paid_fiat: data.paid_fiat ?? 0,
      required_confirmations: data.required_confirmations ?? 0,
      underpaid: Boolean(data.underpaid),
      overpaid: Boolean(data.overpaid),
      invalid: payments.some((payment) => payment.invalid),
      payments,
      late_outputs: late,
    })
  }

  return view
}

function paymentView(row: AddressRow, outputs: OutputRow[], tip: number | null): BsvAdminPayment {
  const own = outputs.filter((output) => output.address === row.id)

  return {
    address: row.id,
    expected_fiat: row.fiat_amount,
    expected_satoshis: row.expected_satoshis,
    bsv_price: row.bsv_price,
    price_locked_until: row.price_locked_until,
    payment_status:
      row.status === "settled"
        ? BsvPaymentStatus.SETTLED
        : row.status === "in_progress"
          ? BsvPaymentStatus.IN_PROGRESS
          : BsvPaymentStatus.NEW,
    confirmations: row.confirmations,
    paid_satoshis: row.paid_satoshis,
    paid_fiat: row.paid_fiat,
    txid: row.txid,
    canceled: Boolean(row.canceled_at),
    invalid: Boolean(row.invalid_at),
    outputs: own.filter((output) => output.kind === "counted").map((output) => ref(output, tip)),
    // Coins that were on the chain before the address was handed out stay in the log only,
    // and so do outputs that were still unconfirmed when the address settled.
    late_outputs: own
      .filter(
        (output) =>
          output.kind === "late" &&
          (Boolean(row.canceled_at) ||
            (row.settled_at !== null && output.first_seen_at > row.settled_at))
      )
      .map((output) => ref(output, tip)),
  }
}

function ref(output: OutputRow, tip: number | null): BsvOutputRef {
  return {
    txid: output.txid,
    vout: output.vout,
    satoshis: output.satoshis,
    confirmations: outputConfirmations(output.block_height, tip),
  }
}
