import { fiatDecimals, roundFiat } from "../ledger"

describe("fiat decimals", () => {
  it("keeps whole units for currencies without a minor unit", () => {
    expect(fiatDecimals("jpy")).toBe(0)
    expect(roundFiat(1499.99, "jpy")).toBe(1500)
  })

  it("keeps three decimals where the currency has them and two elsewhere", () => {
    expect(fiatDecimals("KWD")).toBe(3)
    expect(roundFiat(1.2346, "kwd")).toBe(1.235)
    expect(fiatDecimals("usd")).toBe(2)
    expect(roundFiat(99.996, "usd")).toBe(100)
  })
})
