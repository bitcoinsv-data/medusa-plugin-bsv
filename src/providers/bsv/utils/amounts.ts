export const SATOSHIS_PER_BSV = 100_000_000

const PARTS = 1_000_000n

/**
 * Converts a fiat amount to satoshis using the price of 1 BSV in that
 * currency. Always rounds up, so a quote never asks for less than the order
 * is worth.
 */
export function fiatToSatoshis(fiatAmount: number, bsvPrice: number): number {
  if (!bsvPrice || bsvPrice <= 0 || !Number.isFinite(bsvPrice)) {
    throw new Error("A positive BSV price is required to quote an amount")
  }

  // toPrecision drops binary noise such as 100000.00000000001 before rounding up.
  return Math.ceil(
    Number(((fiatAmount / bsvPrice) * SATOSHIS_PER_BSV).toPrecision(15))
  )
}

/**
 * The satoshis due for a fiat amount at a price: rounded up to the smallest
 * unit, and never less than one satoshi.
 */
export function dueSatoshis(fiatAmount: number, bsvPrice: number): number {
  return Math.max(1, fiatToSatoshis(fiatAmount, bsvPrice))
}

export function satoshisToBsv(satoshis: number): number {
  return satoshis / SATOSHIS_PER_BSV
}

/**
 * Exact decimal text of a satoshi amount with 8 decimals, e.g. `0.00100000`.
 */
export function satoshisToBsvString(satoshis: number): string {
  const value = BigInt(Math.trunc(satoshis))
  const whole = value / BigInt(SATOSHIS_PER_BSV)
  const fraction = (value % BigInt(SATOSHIS_PER_BSV)).toString().padStart(8, "0")

  return `${whole}.${fraction}`
}

/**
 * Converts the BSV decimal a WhatsOnChain style transaction output reports
 * (`vout[].value`) to satoshis. A value with more than 8 decimals is refused.
 */
export function bsvDecimalToSatoshis(value: number | string): number {
  const parsed = typeof value === "string" ? Number(value) : value

  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error("The output value is not a valid amount")
  }

  if (Number(parsed.toFixed(8)) !== parsed) {
    throw new Error("The output value has more than 8 decimals")
  }

  return Math.round(parsed * SATOSHIS_PER_BSV)
}

function scaled(fraction: number): bigint {
  return BigInt(Math.round(fraction * Number(PARTS)))
}

/**
 * The amount that has to arrive for the payment to count as settled, after the
 * merchant's tolerance for a shortfall is applied.
 */
export function minimumAcceptedSatoshis(
  expectedSatoshis: number,
  underpaymentTolerance: number
): number {
  return Number(
    (BigInt(expectedSatoshis) * (PARTS - scaled(underpaymentTolerance))) / PARTS
  )
}

export function isUnderpaid(
  receivedSatoshis: number,
  expectedSatoshis: number,
  underpaymentTolerance: number
): boolean {
  return (
    receivedSatoshis <
    minimumAcceptedSatoshis(expectedSatoshis, underpaymentTolerance)
  )
}

export function isOverpaid(
  receivedSatoshis: number,
  expectedSatoshis: number,
  overpaymentTolerance: number
): boolean {
  return (
    BigInt(receivedSatoshis) * PARTS >
    BigInt(expectedSatoshis) * (PARTS + scaled(overpaymentTolerance))
  )
}
