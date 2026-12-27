import { readFileSync } from "fs"
import Module from "module"
import path from "path"

const EXAMPLES = path.join(__dirname, "..", "..", "examples")

/** The HTML that examples/checkout-page.js serves, built without starting its server. */
function checkoutPage(): string {
  const file = path.join(EXAMPLES, "checkout-page.js")
  const source = readFileSync(file, "utf8").replace(/main\(\)\.catch[\s\S]*$/, "")
  const loaded = new Module(file) as Module & { _compile(code: string, name: string): void }

  loaded._compile(`${source}\nmodule.exports = page`, file)

  return (loaded.exports as (key: string) => string)("pk_test")
}

describe("examples/checkout-page.js", () => {
  const html = checkoutPage()

  it("has no manual price refresh: the amount is re-quoted when the countdown reaches 0", () => {
    expect(html).not.toContain('id="refresh"')
    expect(html).not.toContain("Refresh price")
    expect(html).toContain("if (left <= 0 && Date.now() - requotedAt >= 15000) {")
  })

  it("re-quotes at most every 15 seconds, and reloads the page when a re-quote fails", () => {
    expect(html).toContain("requotedAt = Date.now()")
    expect(html).toMatch(/catch \{\s*location\.reload\(\)\s*\}/)
  })

  it("links the QR code to the payment link in both QR modes", () => {
    expect(html).toContain('$("qr-link").href = uri')
    expect(html).not.toContain('$("qr-link").href = text')
  })

  it("shows the credits outside the payment screen, so the receipt shows them too", () => {
    const credits = html.indexOf('id="credits"')

    expect(credits).toBeGreaterThan(html.indexOf("<!-- Receipt screen -->"))
    expect(credits).toBeLessThan(html.indexOf('id="error"'))
  })

  it("reads the cart every 2 seconds until a payment is seen, then every 30 seconds, also after a failed read", () => {
    expect(html).toContain("pollTimer = setTimeout(poll, seen ? 30000 : 2000)")
    expect(html).not.toMatch(/2 \*\* failures/)
  })

  it("shows a sub-cent remainder with the decimals it needs, never as 0.00", () => {
    const start = html.indexOf("const fiat = (amount) => {")
    const end = html.indexOf("\n  }\n", start)
    const fiat = new Function("session", `${html.slice(start, end + 4)}\nreturn fiat`)({
      data: { currency_code: "usd" },
    }) as (amount: number) => string
    const usd = (amount: number, digits: number) =>
      amount.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits }) + " USD"

    expect(start).toBeGreaterThan(-1)
    expect(fiat(0.004)).toBe(usd(0.004, 3))
    expect(fiat(100)).toBe(usd(100, 2))
    expect(html).toContain('"Pay remaining " + fiat(session.data.expected_fiat)')
  })
})

describe("example scripts", () => {
  it("word a failed admin login the same way", () => {
    const text = "Admin login failed. Check ADMIN_EMAIL / ADMIN_PASSWORD."

    expect(readFileSync(path.join(EXAMPLES, "checkout-page.js"), "utf8")).toContain(text)
    expect(readFileSync(path.join(EXAMPLES, "create-cart.js"), "utf8")).toContain(text)
  })
})
