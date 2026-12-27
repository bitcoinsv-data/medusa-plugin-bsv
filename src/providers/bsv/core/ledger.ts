import { MathBN } from "@medusajs/framework/utils"

import { isOverpaid, isUnderpaid, minimumAcceptedSatoshis } from "../utils/amounts"
import {
  AddressPatch,
  AddressRow,
  OutputKind,
  OutputRow,
} from "../../../modules/bsv-payment/store"
import { Settings } from "./settings"

/**
 * Currencies that have no minor unit, and currencies with three decimals.
 * Every other currency has two.
 */
const ZERO_DECIMAL_CURRENCIES = new Set([
  "BIF", "CLP", "DJF", "GNF", "JPY", "KMF", "KRW", "MGA", "PYG", "RWF",
  "VND", "VUV", "XAF", "XOF", "XPF",
])
const THREE_DECIMAL_CURRENCIES = new Set(["BHD", "IQD", "JOD", "KWD", "OMR", "TND"])

/** Decimal places fiat amounts of a currency are kept to. */
export function fiatDecimals(currencyCode: string): number {
  const code = currencyCode.toUpperCase()

  if (ZERO_DECIMAL_CURRENCIES.has(code)) {
    return 0
  }

  return THREE_DECIMAL_CURRENCIES.has(code) ? 3 : 2
}

export function roundFiat(amount: number, currencyCode = "usd"): number {
  return Number(amount.toFixed(fiatDecimals(currencyCode)))
}

/** What the satoshis of an address are worth at the rate it was quoted at, not rounded. */
function paidValues(rows: AddressRow[]) {
  return rows
    .filter((row) => row.expected_satoshis > 0)
    .map((row) => MathBN.div(MathBN.mult(row.fiat_amount, row.paid_satoshis), row.expected_satoshis))
}

/**
 * The order total: what the active address was quoted for, and what the
 * earlier ones received. Only the sum is rounded to the currency, so many
 * part payments do not move it by a cent.
 */
export function totalFiat(earlier: AddressRow[], active: AddressRow): number {
  return roundFiat(
    MathBN.add(active.fiat_amount, ...paidValues(earlier)).toNumber(),
    active.currency_code
  )
}

/**
 * What is still due on an order total: the total less what the addresses
 * received, each valued at the rate it was quoted at. It is worked out in
 * decimals and not rounded to the currency, so a shortfall smaller than the currency's
 * smallest unit is still due, and is kept as a plain decimal such as 0.004.
 */
export function dueFiat(total: number, rows: AddressRow[]): number {
  return MathBN.sub(total, ...paidValues(rows)).toNumber()
}

/**
 * The window row that holds the chain tip last read for a wallet key. Each
 * key has its own, so a test network key and a live key never share a height.
 */
export function tipWindowId(xpubId: string): string {
  return `tip:${xpubId}`
}

/** Confirmations of an output: 0 in the mempool, otherwise tip - height + 1. */
export function outputConfirmations(height: number | null, tip: number | null): number {
  if (height === null || tip === null) {
    return 0
  }

  return Math.max(0, tip - height + 1)
}

/**
 * Where a newly seen output goes in the ledger for the address it paid.
 * An output paying a settled or canceled address, or one that was already on
 * chain before the address was handed out, never counts.
 */
export function kindFor(row: AddressRow, height: number | null): OutputKind {
  if (row.status === "settled" || row.status === "canceled" || row.canceled_at) {
    return "late"
  }

  if (height !== null && row.issued_height !== null && height < row.issued_height) {
    return "before_issue"
  }

  return "counted"
}

/** Counted outputs that have the confirmations the settings ask for. */
export function confirmedOutputs(
  outputs: OutputRow[],
  tip: number | null,
  settings: Settings
): OutputRow[] {
  return outputs.filter(
    (output) =>
      output.kind === "counted" &&
      outputConfirmations(output.block_height, tip) >= settings.confirmations
  )
}

/**
 * Brings an address row up to what its ledger says: nothing counted yet, in
 * progress, or settled. A row settles once the counted outputs that have the
 * required confirmations reach the quoted amount, or once every counted
 * output is confirmed (a payment that stays short). An output that never
 * confirms therefore cannot hold back a confirmed full payment. What was paid
 * is valued at the rate the address was quoted at. An address whose only
 * payment was dropped by the network waits for a payment again.
 */
export function judgeRow(
  row: AddressRow,
  outputs: OutputRow[],
  tip: number | null,
  settings: Settings,
  now: number
): AddressPatch {
  if (row.status === "settled" || row.status === "canceled") {
    return {}
  }

  if (row.canceled_at) {
    return { status: "canceled" }
  }

  const counted = outputs.filter((output) => output.kind === "counted")

  if (!counted.length) {
    return row.status === "in_progress" ? { status: "new", confirmations: 0, txid: null } : {}
  }

  const confirmed = confirmedOutputs(outputs, tip, settings)
  const paid = confirmed.reduce((sum, output) => sum + output.satoshis, 0)
  const enough =
    paid >= minimumAcceptedSatoshis(row.expected_satoshis, settings.underpaymentTolerance)

  if (confirmed.length && (enough || confirmed.length === counted.length)) {
    return {
      status: "settled",
      settled_at: now,
      confirmations: Math.min(
        ...confirmed.map((output) => outputConfirmations(output.block_height, tip))
      ),
      txid: confirmed[0].txid,
      paid_satoshis: paid,
      paid_fiat: roundFiat((row.fiat_amount * paid) / row.expected_satoshis, row.currency_code),
    }
  }

  return inProgressPatch(counted, tip)
}

/** A row with payments seen but not taken: the counted outputs, least confirmed first. */
export function inProgressPatch(counted: OutputRow[], tip: number | null): AddressPatch {
  return {
    status: "in_progress",
    confirmations: Math.min(
      ...counted.map((output) => outputConfirmations(output.block_height, tip))
    ),
    txid: counted[0].txid,
  }
}

export function isShort(row: AddressRow, settings: Settings): boolean {
  return (
    row.status === "settled" &&
    isUnderpaid(row.paid_satoshis, row.expected_satoshis, settings.underpaymentTolerance)
  )
}

export function isOver(row: AddressRow, settings: Settings): boolean {
  return (
    row.status === "settled" &&
    isOverpaid(row.paid_satoshis, row.expected_satoshis, settings.overpaymentTolerance)
  )
}

/**
 * The address that completed a payment session, from all of its addresses in
 * order. Each address is quoted for whatever the earlier ones left
 * outstanding, so the session is paid once one of them settled with the
 * satoshis it was quoted for, less `paymentTolerance`.
 */
export function paidRow(rows: AddressRow[], settings: Settings): AddressRow | undefined {
  return rows.find((row) => row.status === "settled" && !isShort(row, settings))
}

/**
 * The address of a payment session that the customer and Medusa are shown:
 * the one that completed the payment, else the last one with a payment on its
 * way, else the last one handed out.
 */
export function activeRow(rows: AddressRow[], settings: Settings): AddressRow {
  return (
    paidRow(rows, settings) ??
    [...rows].reverse().find((row) => row.status === "in_progress") ??
    rows[rows.length - 1]
  )
}

/**
 * Whether an address of a payment session holds more than was due on it: more
 * than its own amount, or a payment when an earlier address had completed the
 * session.
 */
export function isOverInSession(row: AddressRow, rows: AddressRow[], settings: Settings): boolean {
  const paid = paidRow(rows, settings)

  return (
    isOver(row, settings) ||
    (row.status === "settled" &&
      row.paid_satoshis > 0 &&
      paid !== undefined &&
      row.sequence_no > paid.sequence_no)
  )
}
