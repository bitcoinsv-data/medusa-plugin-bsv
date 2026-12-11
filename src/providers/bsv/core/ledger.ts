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

/**
 * What is still due on an order total: the total less what the addresses
 * received, each valued at the rate it was quoted at. It is worked out in
 * decimals and not rounded to the currency, so a shortfall smaller than the currency's
 * smallest unit is still due, and is kept as a plain decimal such as 0.004.
 */
export function dueFiat(total: number, rows: AddressRow[]): number {
  const paid = rows
    .filter((row) => row.expected_satoshis > 0)
    .map((row) => MathBN.div(MathBN.mult(row.fiat_amount, row.paid_satoshis), row.expected_satoshis))

  return MathBN.sub(total, ...paid).toNumber()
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
 * is valued at the rate the address was quoted at, and never changes after
 * settlement.
 */
export function judgeRow(
  row: AddressRow,
  outputs: OutputRow[],
  tip: number | null,
  settings: Settings,
  now: number
): AddressPatch {
  if (row.status === "settled" || row.status === "canceled" || row.canceled_at) {
    return {}
  }

  const counted = outputs.filter((output) => output.kind === "counted")

  if (!counted.length) {
    return {}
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
