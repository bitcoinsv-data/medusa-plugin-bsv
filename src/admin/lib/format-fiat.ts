/*
 * formatFiat follows DisplayFormatter.Currency and RoundToSignificant of
 * BTCPay Server, under this notice:
 *
 * MIT License
 *
 * Copyright (c) 2017-2023 btcpayserver
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

/** Intl.NumberFormat takes at most 20 fraction digits. */
const MAX_FRACTION_DIGITS = 20

/**
 * A fiat amount with the currency's decimals, and more when rounding to them
 * would move the amount by 1% or more, so a small amount never shows as
 * zero: a remainder of 0.004 USD shows as $0.004, not $0.00.
 */
export const formatFiat = (amount: number, currency: string) => {
  const code = currency.toUpperCase()
  let digits =
    new Intl.NumberFormat(undefined, { style: "currency", currency: code }).resolvedOptions()
      .maximumFractionDigits ?? 2

  if (amount !== 0) {
    while (
      digits < MAX_FRACTION_DIGITS &&
      Math.abs(Number(amount.toFixed(digits)) - amount) / Math.abs(amount) >= 0.01
    ) {
      digits++
    }
  }

  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: code,
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(amount)
}
