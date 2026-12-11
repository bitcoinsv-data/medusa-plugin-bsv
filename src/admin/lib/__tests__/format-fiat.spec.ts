import { formatFiat } from "../format-fiat"

describe("formatFiat", () => {
  it("shows the currency's own decimals for an ordinary amount", () => {
    expect(formatFiat(100, "usd")).toBe(new Intl.NumberFormat(undefined, { style: "currency", currency: "USD" }).format(100))
    expect(formatFiat(1500, "jpy")).toBe(new Intl.NumberFormat(undefined, { style: "currency", currency: "JPY" }).format(1500))
  })

  it("adds decimals until rounding moves the amount by less than 1%", () => {
    const usd = (amount: number, digits: number) =>
      new Intl.NumberFormat(undefined, {
        style: "currency",
        currency: "USD",
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      }).format(amount)

    expect(formatFiat(0.004, "usd")).toBe(usd(0.004, 3))
    expect(formatFiat(0.004, "usd")).not.toBe(usd(0, 2))
    expect(formatFiat(0.0123, "usd")).toBe(usd(0.0123, 4))
    expect(formatFiat(9.996, "usd")).toBe(usd(10, 2))
  })

  it("never asks Intl for more than 20 decimals", () => {
    expect(() => formatFiat(1e-30, "usd")).not.toThrow()
  })
})
