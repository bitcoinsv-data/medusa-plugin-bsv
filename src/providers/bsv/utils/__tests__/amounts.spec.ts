import {
  bsvDecimalToSatoshis,
  fiatToSatoshis,
  isOverpaid,
  isUnderpaid,
  minimumAcceptedSatoshis,
  satoshisToBsvString,
} from "../amounts"

describe("fiatToSatoshis", () => {
  it.each([
    [100, 100_000, 100_000],
    [100, 125_000, 80_000],
    [60, 120_000, 50_000],
    [0.01, 30, 33_334],
  ])("quotes %s at a price of %s as %s satoshis, rounded up", (fiat, price, sats) => {
    expect(fiatToSatoshis(fiat, price)).toBe(sats)
  })

  it("refuses a missing or non-positive price", () => {
    expect(() => fiatToSatoshis(100, 0)).toThrow(/positive BSV price/)
    expect(() => fiatToSatoshis(100, -1)).toThrow(/positive BSV price/)
    expect(() => fiatToSatoshis(100, NaN)).toThrow(/positive BSV price/)
  })
})

describe("tolerances", () => {
  it("applies the shortfall tolerance with a floor", () => {
    expect(minimumAcceptedSatoshis(100_000, 0)).toBe(100_000)
    expect(minimumAcceptedSatoshis(100_000, 0.02)).toBe(98_000)
    expect(minimumAcceptedSatoshis(33_333, 0.01)).toBe(32_999)
  })

  it.each([
    [99_999, 0, true],
    [100_000, 0, false],
    [98_000, 0.02, false],
    [97_999, 0.02, true],
  ])("isUnderpaid(%s, 100000, %s) is %s", (received, tolerance, expected) => {
    expect(isUnderpaid(received, 100_000, tolerance)).toBe(expected)
  })

  it.each([
    [105_000, 0.05, false],
    [105_001, 0.05, true],
    [100_001, 0, true],
    [100_000, 0, false],
  ])("isOverpaid(%s, 100000, %s) is %s", (received, tolerance, expected) => {
    expect(isOverpaid(received, 100_000, tolerance)).toBe(expected)
  })
})

describe("satoshisToBsvString", () => {
  it.each([
    [0, "0.00000000"],
    [1, "0.00000001"],
    [100_000, "0.00100000"],
    [1_250_000_420, "12.50000420"],
    [2_100_000_000_000_000, "21000000.00000000"],
  ])("formats %s as %s", (sats, text) => {
    expect(satoshisToBsvString(sats)).toBe(text)
  })
})

describe("bsvDecimalToSatoshis", () => {
  it("converts the value printed in the transaction documentation", () => {
    expect(bsvDecimalToSatoshis(12.5000042)).toBe(1_250_000_420)
  })

  it("converts whole and tiny values", () => {
    expect(bsvDecimalToSatoshis(1)).toBe(100_000_000)
    expect(bsvDecimalToSatoshis(0.00000001)).toBe(1)
    expect(bsvDecimalToSatoshis("0.001")).toBe(100_000)
  })

  it("refuses more than 8 decimals", () => {
    expect(() => bsvDecimalToSatoshis(0.123456789)).toThrow(/more than 8 decimals/)
  })

  it("refuses values that are not amounts", () => {
    expect(() => bsvDecimalToSatoshis(NaN)).toThrow()
    expect(() => bsvDecimalToSatoshis(-1)).toThrow()
  })
})
