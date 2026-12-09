import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { PriceUnavailableError, RateClient } from "../rates"
import { clock, mockFetch } from "../chain/__tests__/helpers"
import bananablocks from "../__fixtures__/bananablocks-exchangerate.json"
import woc from "../__fixtures__/woc-exchangerate.json"

const BB = "http://bb.test/api/v1"
const WOC = "http://woc.test/v1/bsv/main"

const make = (handlers: any, providers?: any) => {
  const time = clock()
  const { fetch, calls } = mockFetch(handlers)
  const client = new RateClient({
    providers: providers ?? [
      { name: "bananablocks", baseUrl: BB },
      { name: "whatsonchain", baseUrl: WOC },
    ],
    store: new MemoryStore(),
    fetch,
    now: time.now,
    sleep: time.sleep,
    logger: { warn: jest.fn() },
  })

  return { client, calls, time }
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

  it("keeps BananaBlocks quiet for a minute after rate limit exceeded", async () => {
    const holder: { t?: { now: () => number } } = {}
    const { client, calls, time } = make({
      [`${BB}/exchangerate`]: () => ({ status: 429, body: { error: "rate limit exceeded" } }),
      [`${WOC}/exchangerate`]: () => wocReply(holder.t!),
    })
    const bbCalls = () => calls.filter((call) => call.url.startsWith(BB)).length

    holder.t = time

    await client.getRate("usd")
    ;(client as any).cache.clear()
    time.state.now += 30_000
    await client.getRate("usd")

    expect(bbCalls()).toBe(1)

    ;(client as any).cache.clear()
    time.state.now += 31_000
    await client.getRate("usd")

    expect(bbCalls()).toBe(2)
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
    const client = new RateClient({ store: new MemoryStore(), fetch, logger: { warn: jest.fn() } })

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
    const { client, time } = make(
      {
        [`${CG}/simple/price`]: () => cgReply(holder.t!, 21.5, 11 * 60_000),
        [`${BB}/exchangerate`]: () => bbReply(holder.t!),
      },
      [{ name: "coingecko", baseUrl: CG }, { name: "bananablocks", baseUrl: BB }]
    )

    holder.t = time

    expect((await client.getRate("eur")).source).toBe("bananablocks")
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
