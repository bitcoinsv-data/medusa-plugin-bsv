import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { PriceUnavailableError, RateClient } from "../rates"
import { clock, mockFetch } from "../chain/__tests__/helpers"
import bananablocks from "../__fixtures__/bananablocks-exchangerate.json"
import woc from "../__fixtures__/woc-exchangerate.json"

const BB = "http://bb.test/api/v1"
const WOC = "http://woc.test/v1/bsv/main"

const make = (handlers: any, providers?: any, limits?: any) => {
  const time = clock()
  const { fetch, calls } = mockFetch(handlers)
  const store = new MemoryStore()
  const logger = { error: jest.fn() }
  const client = new RateClient({
    providers: providers ?? [
      { name: "bananablocks", baseUrl: BB },
      { name: "whatsonchain", baseUrl: WOC },
    ],
    store,
    fetch,
    now: time.now,
    sleep: time.sleep,
    logger,
    limits,
  })

  return { client, calls, time, store, logger }
}

const bbReply = (time: { now: () => number }, rate = 23.1, ageMs = 0) => ({
  body: { ...bananablocks, rate, updated_at: new Date(time.now() - ageMs).toISOString() },
})
const wocReply = (time: { now: () => number }, ageMs = 0) => ({
  body: { ...woc, time: Math.floor((time.now() - ageMs) / 1000) },
})

describe("RateClient", () => {
  it("asks BananaBlocks first, with the currency in lower case", async () => {
    const holder: { t?: { now: () => number } } = {}
    const { client, calls, time } = make({
      [`${BB}/exchangerate`]: () => bbReply(holder.t!),
    })

    holder.t = time

    const rate = await client.getRate("EUR")

    expect(rate.source).toBe("bananablocks")
    expect(rate.price).toBe(23.1)
    expect(calls[0].url).toBe(`${BB}/exchangerate?currency=eur`)
  })

  it("falls back to WhatsOnChain for USD when BananaBlocks is down", async () => {
    const holder: { t?: { now: () => number } } = {}
    const { client, time } = make({
      [`${BB}/exchangerate`]: () => ({ status: 503, body: { error: "no rate" } }),
      [`${WOC}/exchangerate`]: () => wocReply(holder.t!),
    })

    holder.t = time

    const rate = await client.getRate("usd")

    expect(rate).toEqual({ price: 27.055, source: "whatsonchain", time: expect.any(Number) })
  })

  it("refuses a BananaBlocks rate in another currency than the one asked, and asks the next source", async () => {
    const holder: { t?: { now: () => number } } = {}
    const { client, time, logger } = make({
      [`${BB}/exchangerate`]: () => bbReply(holder.t!),
      [`${WOC}/exchangerate`]: () => wocReply(holder.t!),
    })

    holder.t = time

    expect((await client.getRate("usd")).source).toBe("whatsonchain")
    expect(logger.error).toHaveBeenCalledWith(
      "The bananablocks price source did not answer: Exchange rate not found (BSVUSD)"
    )
    expect((await client.getRate("eur")).price).toBe(23.1)
  })

  it("does not ask WhatsOnChain for another currency than USD", async () => {
    const { client, calls } = make({
      [`${BB}/exchangerate`]: () => ({ status: 503 }),
      [`${WOC}/exchangerate`]: () => ({ status: 200, body: woc }),
    })

    await expect(client.getRate("eur")).rejects.toBeInstanceOf(PriceUnavailableError)
    expect(calls.some((call) => call.url.startsWith(WOC))).toBe(false)
  })

  it("refuses a rate older than 10 minutes", async () => {
    const holder: { t?: { now: () => number } } = {}
    const { client, time } = make({
      [`${BB}/exchangerate`]: () => bbReply(holder.t!, 23.1, 11 * 60_000),
    })

    holder.t = time

    await expect(client.getRate("eur")).rejects.toThrow(/not available/)
  })

  it("refuses a currency no enabled source quotes", async () => {
    const { client } = make({})

    expect(client.quotes("kes")).toBe(false)
    expect(client.quotes("EUR")).toBe(true)
    expect(client.quotes("usd")).toBe(true)
    await expect(client.getRate("kes")).rejects.toBeInstanceOf(PriceUnavailableError)
  })

  it("quotes only USD with WhatsOnChain alone", () => {
    const { client } = make({}, ["whatsonchain"])

    expect(client.quotes("usd")).toBe(true)
    expect(client.quotes("eur")).toBe(false)
    expect(client.currencies).toEqual(["USD"])
  })

  it("caches a rate for a minute", async () => {
    const holder: { t?: { now: () => number } } = {}
    const { client, calls, time } = make({
      [`${BB}/exchangerate`]: () => bbReply(holder.t!),
    })

    holder.t = time
    await client.getRate("eur")
    await client.getRate("eur")

    expect(calls).toHaveLength(1)

    time.state.now += 61_000
    await client.getRate("eur")

    expect(calls).toHaveLength(2)
  })

  it("handles a 400 for an unsupported code and an unparsable body", async () => {
    const { client } = make({
      [`${BB}/exchangerate`]: () => ({ status: 400, body: { error: "bad currency" } }),
    })

    await expect(client.getRate("eur")).rejects.toBeInstanceOf(PriceUnavailableError)

    const garbage = make({ [`${BB}/exchangerate`]: () => ({ body: { rate: "x" } }) })

    await expect(garbage.client.getRate("eur")).rejects.toBeInstanceOf(PriceUnavailableError)
  })

  it("writes one error line for each source that gives no rate", async () => {
    const { client, logger } = make({
      [`${BB}/exchangerate`]: () => ({ status: 503 }),
      [`${WOC}/exchangerate`]: () => ({ body: "<html>" }),
    })

    await expect(client.getRate("usd")).rejects.toBeInstanceOf(PriceUnavailableError)
    expect(logger.error.mock.calls.map(([line]) => line)).toEqual([
      "The bananablocks price source did not answer: The data service answered 503 (BSVUSD)",
      "The whatsonchain price source did not answer: Could not decode json|Exchange rate not found (BSVUSD)",
    ])
  })

  it("shares the limits of a service's chainProviders entry with its price reads", () => {
    const windows = (client: RateClient) => (client as any).sources[0].guard.windows

    expect(windows(make({}, ["whatsonchain"], { whatsonchain: { perSecond: 10 } }).client)).toEqual([
      expect.objectContaining({ spanMs: 1000, limit: 10 }),
    ])
    expect(windows(make({}, ["whatsonchain"]).client)).toEqual([
      expect.objectContaining({ spanMs: 1000, limit: 1 }),
    ])
  })
})

describe("price source backoff", () => {
  const CG = "http://cg.test/api/v3"
  const ROW = "backoff:price:coingecko"

  const setup = () => {
    const state = { status: 429, ageMs: 0 }
    const holder: { t?: { now: () => number } } = {}
    const made = make(
      {
        [`${CG}/simple/price`]: () =>
          state.status === 200
            ? {
                body: {
                  "bitcoin-cash-sv": {
                    usd: 21.5,
                    last_updated_at: Math.floor((holder.t!.now() - state.ageMs) / 1000),
                  },
                },
              }
            : { status: state.status },
      },
      [{ name: "coingecko", baseUrl: CG }]
    )

    holder.t = made.time

    const cgCalls = () => made.calls.length
    const ask = async () => {
      ;(made.client as any).cache.clear()
      await made.client.getRate("usd").catch(() => undefined)
    }
    const backoff = async () => {
      const row = await made.store.getWindow(ROW)

      return row
        ? { seconds: Number(row.value), skipMs: row.until === null ? 0 : row.until - made.time.now() }
        : undefined
    }

    return { ...made, state, cgCalls, ask, backoff }
  }

  it("skips a source 5 s after a first failure, then 10 s, then 20 s", async () => {
    const { ask, cgCalls, backoff, time } = setup()

    await ask()
    expect(await backoff()).toEqual({ seconds: 5, skipMs: 5000 })

    time.state.now += 4_999
    await ask()
    expect(cgCalls()).toBe(1)

    time.state.now += 1
    await ask()
    expect(cgCalls()).toBe(2)
    expect(await backoff()).toEqual({ seconds: 10, skipMs: 10_000 })

    time.state.now += 10_000
    await ask()
    expect(await backoff()).toEqual({ seconds: 20, skipMs: 20_000 })
  })

  it("after a success, a failure skips the source 10 s", async () => {
    const { ask, backoff, state, time } = setup()

    state.status = 200
    await ask()
    expect(await backoff()).toEqual({ seconds: 5, skipMs: 0 })

    state.status = 429
    time.state.now += 61_000
    await ask()
    expect(await backoff()).toEqual({ seconds: 10, skipMs: 10_000 })
  })

  it("still skips the source 10 s when it fails days after its last success", async () => {
    const { ask, backoff, state, store, time } = setup()

    state.status = 200
    await ask()

    time.state.now += 3 * 24 * 60 * 60 * 1000
    await store.purgeWindows(time.now() - 2 * 24 * 60 * 60 * 1000)

    state.status = 429
    await ask()
    expect(await backoff()).toEqual({ seconds: 10, skipMs: 10_000 })
  })

  it("stops at 5 minutes after 10 failures in a row", async () => {
    const { ask, backoff, time } = setup()

    for (let i = 0; i < 10; i++) {
      await ask()
      time.state.now += 301_000
    }

    expect((await backoff())!.seconds).toBe(300)
  })

  it("leaves the backoff alone for a stale answer", async () => {
    const { ask, backoff, state, store, time } = setup()

    state.status = 200
    await ask()

    const before = await store.getWindow(ROW)

    state.ageMs = 11 * 60_000
    time.state.now += 61_000
    await ask()

    expect(await store.getWindow(ROW)).toEqual(before)
    expect((await backoff())!.seconds).toBe(5)
  })

  it("skips BananaBlocks 10 s, not a minute, after a busy 429 that follows a success", async () => {
    const holder: { t?: { now: () => number } } = {}
    let status = 200
    const { client, calls, time, store } = make(
      {
        [`${BB}/exchangerate`]: () =>
          status === 200 ? bbReply(holder.t!) : { status: 429, body: { error: "server busy" } },
      },
      [{ name: "bananablocks", baseUrl: BB }]
    )

    holder.t = time
    await client.getRate("eur")

    status = 429
    ;(client as any).cache.clear()
    time.state.now += 61_000
    await client.getRate("eur").catch(() => undefined)

    const row = await store.getWindow("backoff:price:bananablocks")

    expect(row).toEqual(expect.objectContaining({ value: "10", until: time.now() + 10_000 }))

    status = 200
    time.state.now += 10_000
    ;(client as any).cache.clear()
    await client.getRate("eur")

    expect(calls.length).toBeGreaterThanOrEqual(3)
  })
})

describe("CoinGecko", () => {
  const CG = "http://cg.test/api/v3"
  const cgReply = (time: { now: () => number }, price = 21.5, ageMs = 0) => ({
    body: { "bitcoin-cash-sv": { eur: price, usd: price, last_updated_at: Math.floor((time.now() - ageMs) / 1000) } },
  })

  it("is the first price source by default, then BananaBlocks", async () => {
    const { fetch, calls } = mockFetch({
      "https://api.coingecko.com/api/v3/simple/price": () => ({ status: 503 }),
      "https://bananablocks.com/api/v1/exchangerate": () => ({ status: 503 }),
    })
    const client = new RateClient({ store: new MemoryStore(), fetch, logger: { error: jest.fn() } })

    await expect(client.getRate("eur")).rejects.toBeInstanceOf(PriceUnavailableError)
    expect(calls.map((call) => call.url.split("?")[0])).toEqual([
      "https://api.coingecko.com/api/v3/simple/price",
      "https://bananablocks.com/api/v1/exchangerate",
    ])
  })

  it("reads the simple price of Bitcoin SV, and its time in seconds", async () => {
    const holder: { t?: { now: () => number } } = {}
    const { client, calls, time } = make(
      { [`${CG}/simple/price`]: () => cgReply(holder.t!) },
      [{ name: "coingecko", baseUrl: CG }, "bananablocks"]
    )

    holder.t = time

    const rate = await client.getRate("EUR")

    expect(rate).toEqual({ price: 21.5, source: "coingecko", time: Math.floor(time.now() / 1000) * 1000 })
    expect(calls[0].url).toBe(
      `${CG}/simple/price?ids=bitcoin-cash-sv&vs_currencies=eur&include_last_updated_at=true`
    )
  })

  it("sends a key of the merchant's own account in CoinGecko's header", async () => {
    const holder: { t?: { now: () => number } } = {}
    let seen: unknown
    const { client, time } = make(
      {
        [`${CG}/simple/price`]: (_url: string, init: RequestInit) => {
          seen = init.headers

          return cgReply(holder.t!)
        },
      },
      [{ name: "coingecko", baseUrl: CG, apiKey: "demo-key" }]
    )

    holder.t = time
    await client.getRate("usd")

    expect(JSON.stringify(seen)).toContain("x-cg-demo-api-key")
  })

  it("falls back to BananaBlocks when CoinGecko is down or its answer is stale", async () => {
    const holder: { t?: { now: () => number } } = {}
    const { client, time, logger } = make(
      {
        [`${CG}/simple/price`]: () => cgReply(holder.t!, 21.5, 11 * 60_000),
        [`${BB}/exchangerate`]: () => ({ body: { ...bbReply(holder.t!).body, currency: "USD" } }),
      },
      [{ name: "coingecko", baseUrl: CG }, { name: "bananablocks", baseUrl: BB }]
    )

    holder.t = time

    expect((await client.getRate("usd")).source).toBe("bananablocks")
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      "The coingecko price source did not answer: Exchange rate is stale (BSVUSD)"
    )
  })

  it("quotes more currencies than BananaBlocks does, and refuses one nobody quotes", () => {
    const { client } = make({}, [{ name: "coingecko", baseUrl: CG }, { name: "bananablocks", baseUrl: BB }])
    const bananaOnly = make({}, [{ name: "bananablocks", baseUrl: BB }]).client

    expect(client.quotes("sek")).toBe(true)
    expect(client.quotes("CHF")).toBe(true)
    expect(client.quotes("kes")).toBe(false)
    expect(bananaOnly.quotes("sek")).toBe(false)
    expect(client.currencies).toEqual(expect.arrayContaining(["USD", "EUR", "SEK"]))
  })

  it("answers nothing for a currency its answer leaves out", async () => {
    const holder: { t?: { now: () => number } } = {}
    const { client, time } = make(
      { [`${CG}/simple/price`]: () => ({ body: { "bitcoin-cash-sv": { last_updated_at: 1 } } }) },
      [{ name: "coingecko", baseUrl: CG }]
    )

    holder.t = time

    await expect(client.getRate("eur")).rejects.toBeInstanceOf(PriceUnavailableError)
  })
})
