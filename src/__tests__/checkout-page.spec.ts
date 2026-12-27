import { readFileSync } from "fs"
import Module from "module"
import path from "path"

/** The HTML that examples/checkout-page.js serves, built without starting its server. */
const PAGE = (() => {
  const file = path.join(__dirname, "..", "..", "examples", "checkout-page.js")
  const source = readFileSync(file, "utf8").replace(/main\(\)\.catch[\s\S]*$/, "")
  const loaded = new Module(file) as Module & { _compile(code: string, name: string): void }

  loaded._compile(`${source}\nmodule.exports = page`, file)

  return (loaded.exports as (key: string) => string)("pk_test")
})()
const SCRIPT = PAGE.slice(PAGE.lastIndexOf("<script>") + 8, PAGE.lastIndexOf("</script>"))
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0)

type Answer = Record<string, unknown> | undefined

/** Runs the page's own script on a small stand-in for the browser. */
function open(server: (method: string, url: string) => Answer | Promise<Answer>) {
  const elements = new Map<string, any>()
  const element = (id: string) => {
    if (!elements.has(id)) {
      const tag = new RegExp(`<[^>]*id="${id}"[^>]*>([^<]*)`).exec(PAGE)
      const names = /class="([^"]*)"/.exec(tag?.[0] ?? "")?.[1].split(/\s+/) ?? []
      const classes = new Set(names)
      const listeners: Record<string, () => unknown> = {}

      elements.set(id, {
        textContent: tag?.[1] ?? "",
        value: "",
        style: {},
        dataset: {},
        addEventListener: (name: string, run: () => unknown) => void (listeners[name] = run),
        click: () => listeners.click?.(),
        closest: () => null,
        classList: {
          add: (name: string) => classes.add(name),
          remove: (name: string) => classes.delete(name),
          contains: (name: string) => classes.has(name),
          toggle: (name: string, on = !classes.has(name)) =>
            on ? classes.add(name) : classes.delete(name),
        },
      })
    }

    return elements.get(id)
  }
  const calls: string[] = []
  const location = { reload: jest.fn(), href: "" }
  const fetch = async (url: string, init: { method?: string } = {}) => {
    const method = init.method ?? "GET"

    calls.push(method)

    const answer = await server(method, url)

    return { ok: Boolean(answer), status: answer ? 200 : 503, json: async () => answer }
  }
  const QRCode = Object.assign(class {}, { CorrectLevel: { M: 0 } })

  new Function("document", "window", "location", "navigator", "fetch", "QRCode", SCRIPT)(
    { getElementById: element, querySelector: element, querySelectorAll: () => [] },
    { location },
    location,
    {},
    fetch,
    QRCode
  )

  return {
    element,
    calls,
    location,
    posts: () => calls.filter((method) => method === "POST").length,
    shown: (id: string) => !element(id).classList.contains("hidden"),
  }
}

const data = (more: Record<string, unknown> = {}) => ({
  session_id: "payses_1",
  address: "1first",
  expected_satoshis: 100_000,
  expected_fiat: 100,
  fiat_amount: 100,
  currency_code: "usd",
  paid_fiat: 0,
  paid_satoshis: 0,
  seen_satoshis: 0,
  bsv_price: 100_000,
  price_locked_until: NOW + 600_000,
  payment_uri: "bitcoin:1first",
  payment_status: 0,
  confirmations: 0,
  required_confirmations: 2,
  txid: null,
  underpaid: false,
  credits: [],
  ...more,
})

const cart = (session: ReturnType<typeof data>, more: Record<string, unknown> = {}) => ({
  cart: {
    completed_at: null,
    payment_collection: {
      payment_sessions: [{ id: "payses_1", provider_id: "pp_bsv_bsv", data: session }],
    },
    ...more,
  },
})

const quote = (session: ReturnType<typeof data>) => ({
  payment_session: { id: "payses_1", data: session },
})

const placed = { completed_at: "2026-12-03T11:00:00Z" }

beforeEach(() => {
  jest.useFakeTimers({ now: NOW })
})

afterEach(() => {
  jest.useRealTimers()
})

describe("examples/checkout-page.js in use", () => {
  it("reads the cart again when the first read fails, and clears the message", async () => {
    let up = false
    const page = open(() => (up ? cart(data()) : undefined))

    await jest.advanceTimersByTimeAsync(3000)
    expect(page.element("error").textContent).toBe("Cart request failed with 503")
    expect(page.shown("error")).toBe(true)

    up = true
    await jest.advanceTimersByTimeAsync(5000)

    expect(page.element("address").value).toBe("1first")
    expect(page.shown("error")).toBe(false)
    expect(page.location.reload).not.toHaveBeenCalled()
  })

  it("asks for a new price again when the store kept the old one", async () => {
    let answered = false
    let stored = data({ price_locked_until: NOW + 1000 })
    const page = open((method) => {
      if (method === "POST" && answered) {
        stored = data({ expected_satoshis: 90_000, price_locked_until: NOW + 900_000 })
      }

      return method === "POST" ? quote(stored) : cart(stored)
    })

    await jest.advanceTimersByTimeAsync(5000)
    expect(page.posts()).toBe(1)

    answered = true
    await jest.advanceTimersByTimeAsync(20_000)

    expect(page.posts()).toBe(2)
    expect(page.element("amount").value).toBe("0.00090000")

    await jest.advanceTimersByTimeAsync(60_000)
    expect(page.posts()).toBe(2)
  })

  it("keeps the price fresh on a page left open for a day, also when the computer slept", async () => {
    let quoted = data()
    const page = open((method) => {
      if (method === "POST") {
        quoted = data({ expected_satoshis: quoted.expected_satoshis + 1, price_locked_until: Date.now() + 600_000 })

        return quote(quoted)
      }

      return cart(quoted)
    })

    for (let hour = 0; hour < 24; hour += 1) {
      await jest.advanceTimersByTimeAsync(3_600_000)
      expect(page.element("amount").value).toBe((quoted.expected_satoshis / 1e8).toFixed(8))
      expect(quoted.price_locked_until).toBeGreaterThan(Date.now())
    }

    // No timer runs while the computer sleeps.
    jest.setSystemTime(Date.now() + 8 * 3_600_000)
    await jest.advanceTimersByTimeAsync(2000)
    expect(quoted.price_locked_until).toBeGreaterThan(Date.now())
    expect(page.element("amount").value).toBe((quoted.expected_satoshis / 1e8).toFixed(8))
    expect(page.location.reload).not.toHaveBeenCalled()
  })

  it("shows a new amount or address at the next read of the cart", async () => {
    let session = data()
    const page = open(() => cart(session))

    await jest.advanceTimersByTimeAsync(1000)
    expect(page.element("amount").value).toBe("0.00100000")

    session = data({ address: "1other", expected_satoshis: 150_000, fiat_amount: 150, payment_uri: "bitcoin:1other" })
    await jest.advanceTimersByTimeAsync(2000)

    expect(page.element("address").value).toBe("1other")
    expect(page.element("amount").value).toBe("0.00150000")
    expect(page.element("cart-total").textContent).toMatch(/^150/)
    expect(page.element("wallet-link").href).toBe("bitcoin:1other")
  })

  it("does not go back to the old price when an older read of the cart arrives after the new one", async () => {
    const old = data({ price_locked_until: NOW + 3000 })
    const renewed = data({ expected_satoshis: 90_000, price_locked_until: NOW + 900_000 })
    const waiting: (() => void)[] = []
    let slow = false
    const page = open((method) => {
      if (method === "POST") {
        return quote(renewed)
      }

      return slow ? new Promise((resolve) => waiting.push(() => resolve(cart(old)))) : cart(old)
    })

    await jest.advanceTimersByTimeAsync(1000)
    slow = true
    await jest.advanceTimersByTimeAsync(3000)
    expect(page.element("amount").value).toBe("0.00090000")
    expect(waiting).toHaveLength(1)

    waiting[0]()
    await jest.advanceTimersByTimeAsync(1000)
    expect(page.element("amount").value).toBe("0.00090000")
  })

  it("takes the address off the screen when the payment session is gone", async () => {
    let server: () => Answer = () => cart(data())
    const page = open(() => server())

    await jest.advanceTimersByTimeAsync(1000)
    expect(page.element("address").value).toBe("1first")

    server = () => ({ cart: { completed_at: null, payment_collection: { payment_sessions: [] } } })
    await jest.advanceTimersByTimeAsync(2000)
    expect(page.location.reload).toHaveBeenCalledTimes(1)

    const reloaded = open(() => server())

    await jest.advanceTimersByTimeAsync(1000)
    expect(reloaded.element("address").value).toBe("")
    expect(reloaded.element("error").textContent).toBe("No BSV session on this cart.")
  })

  it("takes the address off the screen when the payment session was canceled", async () => {
    const canceled = data({ price_locked_until: NOW + 1000, canceled_at: NOW } as never)
    let session = data({ price_locked_until: NOW + 1000 })
    const page = open((method) => {
      if (method === "POST") {
        session = canceled

        return quote(canceled)
      }

      return cart(session)
    })

    await jest.advanceTimersByTimeAsync(1500)
    expect(page.location.reload).toHaveBeenCalledTimes(1)

    const reloaded = open(() => cart(canceled))

    await jest.advanceTimersByTimeAsync(1000)
    expect(reloaded.element("address").value).toBe("")
    expect(reloaded.element("error").textContent).toBe("No BSV session on this cart.")
  })

  it("shows the payment screen again when the network dropped the payment", async () => {
    let session = data({ payment_status: 1, seen_satoshis: 100_000, txid: "tx1" })
    const server = (method: string, url: string) =>
      url.endsWith("/complete")
        ? { type: "order", order: { id: "order_1" } }
        : method === "POST"
          ? quote(data({ price_locked_until: NOW + 900_000 }))
          : cart(session, placed)
    const page = open(server)

    await jest.advanceTimersByTimeAsync(1000)
    expect(page.shown("receipt")).toBe(true)
    expect(page.shown("payment")).toBe(false)

    session = data({ price_locked_until: NOW - 1000 })
    await jest.advanceTimersByTimeAsync(31_000)
    expect(page.shown("receipt")).toBe(false)
    expect(page.shown("payment")).toBe(true)
    expect(page.shown("dropped")).toBe(true)

    // The same after a reload.
    const reloaded = open(server)

    await jest.advanceTimersByTimeAsync(1000)
    expect(reloaded.shown("receipt")).toBe(false)
    expect(reloaded.shown("payment")).toBe(true)
    expect(reloaded.shown("dropped")).toBe(true)
  })

  it("shows the payment screen again when the payment was dropped before the order was placed", async () => {
    let session = data({ payment_status: 1, seen_satoshis: 100_000, txid: "tx1" })
    const page = open(() => cart(session))

    await jest.advanceTimersByTimeAsync(1000)
    expect(page.shown("receipt")).toBe(true)
    expect(page.shown("dropped")).toBe(false)

    session = data()
    await jest.advanceTimersByTimeAsync(31_000)
    expect(page.shown("receipt")).toBe(false)
    expect(page.shown("payment")).toBe(true)
    expect(page.shown("dropped")).toBe(true)
  })

  it("shows the payment screen again when the payment of the remainder was dropped", async () => {
    const rest = {
      address: "1rest",
      expected_satoshis: 40_000,
      expected_fiat: 40,
      paid_fiat: 60,
      price_locked_until: NOW + 900_000,
    }
    let session = data({ ...rest, underpaid: true })
    const page = open((method, url) =>
      url.endsWith("/complete")
        ? { type: "order", order: { id: "order_1" } }
        : method === "POST"
          ? quote(session)
          : cart(session, placed)
    )

    await jest.advanceTimersByTimeAsync(1000)
    expect(page.shown("payment")).toBe(true)
    expect(page.shown("dropped")).toBe(false)

    session = data({ ...rest, payment_status: 1, seen_satoshis: 40_000, txid: "tx2" })
    await jest.advanceTimersByTimeAsync(3000)
    expect(page.element("receipt-title").textContent).toBe("Payment received")

    session = data({ ...rest, underpaid: true })
    await jest.advanceTimersByTimeAsync(31_000)
    expect(page.shown("receipt")).toBe(false)
    expect(page.shown("payment")).toBe(true)
    expect(page.shown("dropped")).toBe(true)
    expect(page.element("address").value).toBe("1rest")
  })

  it("keeps offering the remainder of a short payment while nobody pays it", async () => {
    const short = data({
      payment_status: 2,
      confirmations: 2,
      paid_satoshis: 60_000,
      seen_satoshis: 60_000,
      paid_fiat: 60,
      txid: "tx1",
      underpaid: true,
    })
    const rest = data({
      address: "1rest",
      expected_satoshis: 40_000,
      expected_fiat: 40,
      paid_fiat: 60,
      underpaid: true,
      price_locked_until: NOW + 900_000,
    })
    let asked = false
    const server = (method: string) => {
      asked ||= method === "POST"

      return method === "POST" ? quote(rest) : cart(asked ? rest : short, placed)
    }
    const page = open(server)

    await jest.advanceTimersByTimeAsync(1000)
    expect(page.element("receipt-title").textContent).toBe("Partial payment received")
    expect(page.shown("pay-remaining")).toBe(true)

    await jest.advanceTimersByTimeAsync(120_000)
    expect(page.element("receipt-title").textContent).toBe("Partial payment received")
    expect(page.shown("underpaid")).toBe(true)
    expect(page.shown("pay-remaining")).toBe(true)

    await page.element("pay-remaining").click()
    await jest.advanceTimersByTimeAsync(10_000)
    expect(page.shown("payment")).toBe(true)
    expect(page.shown("dropped")).toBe(false)
    expect(page.shown("receipt")).toBe(false)

    // Opened again later, the page asks for the remainder at once.
    const reloaded = open(server)

    await jest.advanceTimersByTimeAsync(1000)
    expect(reloaded.shown("payment")).toBe(true)
    expect(reloaded.element("address").value).toBe("1rest")
    expect(reloaded.shown("receipt")).toBe(false)
  })
})
