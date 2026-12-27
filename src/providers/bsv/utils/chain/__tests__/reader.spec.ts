import { MemoryStore } from "../../../../../modules/bsv-payment/__tests__/memory-store"
import { ChainReader } from "../reader"
import { ServiceGuard } from "../guard"
import chainInfo from "../../__fixtures__/woc-chain-info.json"
import confirmedHistory from "../../__fixtures__/woc-history-all-confirmed.json"
import unconfirmedHistory from "../../__fixtures__/woc-history-all-unconfirmed.json"
import bitailsHistory from "../../__fixtures__/bitails-history.json"
import bitailsMulti from "../../__fixtures__/bitails-unspent-multi.json"
import bitailsNetwork from "../../__fixtures__/bitails-network-info.json"
import bbSummary from "../../__fixtures__/bananablocks-stats-summary.json"
import wocTx from "../../__fixtures__/woc-tx.json"
import {
  A1,
  A1_SCRIPT,
  A2,
  A2_SCRIPT,
  BB,
  BITAILS,
  clock,
  history,
  mockFetch,
  reader,
  tx,
  WOC,
} from "./helpers"

const TXID = "c1d32f28baa27a376ba977f6a8de6ce0a87041157cef0274b20bfda2b0d8df96"
const watch = [{ address: A1, script: A1_SCRIPT }]
const all3 = [
  { name: "whatsonchain", baseUrl: WOC },
  { name: "bananablocks", baseUrl: BB },
  { name: "bitails", baseUrl: BITAILS },
] as const

describe("ChainReader with WhatsOnChain", () => {
  it("finds a confirmed output with its height from the documented shapes", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ body: confirmedHistory }),
      [`${WOC}/txs`]: () => ({ body: [wocTx] }),
    })
    const { reader: r } = reader({ providers: [{ name: "whatsonchain", baseUrl: WOC }], fetch })

    const result = await r.readAddresses(watch)

    expect(result.get(A1)).toEqual({
      outputs: [{ txid: TXID, vout: 0, satoshis: 1_250_000_420, height: 575191 }],
      reportedBy: ["whatsonchain"],
      complete: true,
    })
    expect(calls.map((call) => call.url)).toEqual([
      `${WOC}/addresses/history/all`,
      `${WOC}/txs`,
    ])
    expect(calls[0].body).toEqual({ addresses: [A1] })
    expect(calls[1].body).toEqual({ txids: [TXID] })
  })

  it("sees an output in the mempool as unconfirmed", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ body: unconfirmedHistory }),
      [`${WOC}/txs`]: () => ({ body: [wocTx] }),
    })
    const { reader: r } = reader({ providers: [{ name: "whatsonchain", baseUrl: WOC }], fetch })

    const result = await r.readAddresses(watch)

    expect(result.get(A1)!.outputs[0].height).toBeNull()
  })

  it("ignores outputs that pay another script and spends of the address", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({
        body: [history(A1, [{ tx_hash: "aa".repeat(32), height: 10 }])],
      }),
      [`${WOC}/txs`]: () => ({
        body: [
          tx("aa".repeat(32), [
            { n: 0, sats: 1000, script: A2_SCRIPT },
            { n: 1, sats: 2000, script: A1_SCRIPT },
            { n: 2, sats: 3000, script: "6a0568656c6c6f" },
          ]),
        ],
      }),
    })
    const { reader: r } = reader({ providers: [{ name: "whatsonchain", baseUrl: WOC }], fetch })

    const result = await r.readAddresses(watch)

    expect(result.get(A1)!.outputs).toEqual([
      { txid: "aa".repeat(32), vout: 1, satoshis: 2000, height: 10 },
    ])
  })

  it("does not read a transaction again once it is known", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ body: confirmedHistory }),
      [`${WOC}/txs`]: () => ({ body: [wocTx] }),
    })
    const { reader: r } = reader({ providers: [{ name: "whatsonchain", baseUrl: WOC }], fetch })

    await r.readAddresses(watch)
    await r.readAddresses(watch)

    expect(calls.filter((call) => call.url.endsWith("/txs"))).toHaveLength(1)
  })

  it("reads at most 20 addresses per call", async () => {
    const addresses = Array.from({ length: 45 }, (_, i) => ({ address: `addr${i}`, script: "00" }))
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: (_url, init) => ({
        body: (JSON.parse(String(init.body)).addresses as string[]).map((a) => history(a)),
      }),
    })
    const { reader: r } = reader({ providers: [{ name: "whatsonchain", baseUrl: WOC }], fetch })

    const result = await r.readAddresses(addresses)

    expect(result.size).toBe(45)
    expect(calls.map((call) => call.body.addresses.length)).toEqual([20, 20, 5])
  })

  it("reads the tip", async () => {
    const { fetch } = mockFetch({ [`${WOC}/chain/info`]: () => ({ body: chainInfo }) })
    const { reader: r } = reader({ providers: [{ name: "whatsonchain", baseUrl: WOC }], fetch })

    expect(await r.tip()).toEqual({ height: 905064, provider: "whatsonchain" })
  })

  it("sends the key as the WhatsOnChain header", async () => {
    let seen: any
    const { fetch } = mockFetch({
      [`${WOC}/chain/info`]: (_url, init) => {
        seen = init.headers
        return { body: chainInfo }
      },
    })
    const { reader: r } = reader({
      providers: [{ name: "whatsonchain", baseUrl: WOC, apiKey: "mainnet_abc" }],
      fetch,
    })

    await r.tip()

    expect(seen.authorization).toBe("mainnet_abc")
  })
})

describe("provider order and fallback", () => {
  it("falls back to the BananaBlocks mirror when WhatsOnChain fails", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ status: 500, body: "boom" }),
      [`${BB}/bsv/main/addresses/history/all`]: () => ({ body: unconfirmedHistory }),
      [`${BB}/bsv/main/txs`]: () => ({ body: [wocTx] }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.readAddresses(watch)

    expect(result.get(A1)!.reportedBy).toEqual(["bananablocks"])
    expect(result.get(A1)!.outputs[0].height).toBeNull()
    expect(calls.map((call) => new URL(call.url).host)).toEqual([
      "woc.test",
      "bb.test",
      "bb.test",
    ])
  })

  it("reaches Bitails when both others fail", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ status: 500 }),
      [`${BB}/bsv/main/addresses/history/all`]: () => ({ status: 502 }),
      [`${BITAILS}/address/unspent/multi`]: () => ({ body: bitailsMulti }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.readAddresses([
      { address: A1, script: A1_SCRIPT },
      { address: A2, script: A2_SCRIPT },
    ])

    expect(result.get(A1)!.reportedBy).toEqual(["bitails"])
    expect(result.get(A1)!.outputs).toEqual([
      { txid: TXID, vout: 0, satoshis: 1_250_000_420, height: 575191 },
    ])
    // The `time` field comes as a string in one entry and a number in the other.
    expect(result.get(A2)!.outputs[0].satoshis).toBe(5000)
  })

  it("leaves an address out of the result when no service could read it", async () => {
    const { fetch } = mockFetch({
      [WOC]: () => ({ status: 500 }),
      [BB]: () => ({ status: 500 }),
      [BITAILS]: () => ({ status: 500 }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.readAddresses(watch)

    expect(result.size).toBe(0)
  })
})

describe("BananaBlocks rules", () => {
  const bbOnly = (handlers: any) => {
    const { fetch, calls } = mockFetch(handlers)

    return { ...reader({ providers: [{ name: "bananablocks", baseUrl: BB }], fetch }), calls }
  }

  it("rate limit exceeded: no BananaBlocks call for 60 seconds", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ status: 500 }),
      [`${BB}/bsv/main/addresses/history/all`]: () => ({
        status: 429,
        body: { error: "rate limit exceeded" },
      }),
    })
    const { reader: r, time } = reader({
      providers: [
        { name: "whatsonchain", baseUrl: WOC },
        { name: "bananablocks", baseUrl: BB },
      ],
      fetch,
    })

    await r.readAddresses(watch)
    r.beginRun()
    time.state.now += 30_000
    await r.readAddresses(watch)

    expect(calls.filter((call) => call.url.startsWith(BB))).toHaveLength(1)

    r.beginRun()
    time.state.now += 31_000
    await r.readAddresses(watch)

    expect(calls.filter((call) => call.url.startsWith(BB))).toHaveLength(2)
  })

  it("server busy: waits the Retry-After seconds, not a minute, and retries", async () => {
    let attempts = 0
    const { reader: r, time, calls } = bbOnly({
      [`${BB}/bsv/main/addresses/history/all`]: () => {
        attempts += 1

        return attempts === 1
          ? { status: 429, body: { error: "server busy, retry shortly" }, headers: { "retry-after": "5" } }
          : { body: [history(A1)] }
      },
    })

    const result = await r.readAddresses(watch)

    expect(result.has(A1)).toBe(true)
    expect(time.state.slept).toContain(5000)
    expect(calls).toHaveLength(2)
  })

  it("503 with Retry-After: waits and retries", async () => {
    let attempts = 0
    const { reader: r, time } = bbOnly({
      [`${BB}/bsv/main/addresses/history/all`]: () => {
        attempts += 1

        return attempts === 1
          ? { status: 503, body: { error: "Transaction index temporarily unavailable" }, headers: { "retry-after": "3" } }
          : { body: [history(A1)] }
      },
    })

    await r.readAddresses(watch)

    expect(time.state.slept).toContain(3000)
    expect(attempts).toBe(2)
  })

  it("409: starts again and does not count an output twice", async () => {
    let attempts = 0
    const { reader: r } = bbOnly({
      [`${BB}/bsv/main/addresses/history/all`]: () => {
        attempts += 1

        return attempts === 1
          ? { status: 409, body: { error: "stale" } }
          : { body: [history(A1, [{ tx_hash: TXID, height: 575191 }, { tx_hash: TXID, height: 575191 }])] }
      },
      [`${BB}/bsv/main/txs`]: () => ({ body: [wocTx] }),
    })

    const result = await r.readAddresses(watch)

    expect(attempts).toBe(2)
    expect(result.get(A1)!.outputs).toHaveLength(1)
  })

  it("X-RateLimit-Remaining 0: no more calls to the service this minute", async () => {
    const { fetch, calls } = mockFetch({
      [`${BB}/bsv/main/addresses/history/all`]: () => ({
        body: [history(A1)],
        headers: { "x-ratelimit-remaining": "0" },
      }),
    })
    const { reader: r, time } = reader({ providers: [{ name: "bananablocks", baseUrl: BB }], fetch })

    await r.readAddresses(watch)
    await r.readAddresses(watch)

    expect(calls).toHaveLength(1)

    // The next minute starts a fresh window.
    time.state.now += 60_000
    await r.readAddresses(watch)

    expect(calls).toHaveLength(2)
  })

  it("an unreliable unconfirmed half adds nothing and the next service is asked too", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ status: 500 }),
      [`${BB}/bsv/main/addresses/history/all`]: () => ({
        body: [
          history(A1, [], [{ tx_hash: "bb".repeat(32) }], {
            unconfirmedError: "unconfirmed balance unavailable: mempool tracker not ready; retry shortly",
          }),
        ],
        headers: { "x-bb-unconfirmed-reliable": "false" },
      }),
      [`${BITAILS}/address/${A1}/unspent`]: () => ({ body: bitailsMulti[0] }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.readAddresses(watch)

    // The unreliable list was not trusted: its transaction was never read.
    expect(calls.some((call) => call.url === `${BB}/bsv/main/txs`)).toBe(false)
    expect(result.get(A1)!.reportedBy).toEqual(["bananablocks", "bitails"])
    expect(result.get(A1)!.outputs).toHaveLength(1)
  })

  it.each([
    [
      "answers one half with an error",
      { ...history(A1), unconfirmed: { result: null, error: "Failed to get History data" } },
    ],
    ["leaves the address out", history(A2)],
  ])("asks the next service when one %s: that is not an answer that nothing was paid", async (_name, entry) => {
    const { fetch } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ body: [entry] }),
      [`${BB}/bsv/main/addresses/history/all`]: () => ({
        body: [history(A1, [], [{ tx_hash: "bb".repeat(32) }])],
      }),
      [`${BB}/bsv/main/txs`]: () => ({
        body: [tx("bb".repeat(32), [{ n: 0, sats: 700, script: A1_SCRIPT }])],
      }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    expect((await r.readAddresses(watch)).get(A1)).toEqual({
      outputs: [{ txid: "bb".repeat(32), vout: 0, satoshis: 700, height: null }],
      reportedBy: ["whatsonchain", "bananablocks"],
      complete: true,
    })

    const alone = reader({ providers: [all3[0]], fetch })

    expect((await alone.reader.readAddresses(watch)).get(A1)).toEqual({
      outputs: [],
      reportedBy: ["whatsonchain"],
      complete: false,
    })
  })

  it("a failing bulk transaction call falls back to single reads on the same service", async () => {
    const { reader: r, calls } = bbOnly({
      [`${BB}/bsv/main/addresses/history/all`]: () => ({ body: confirmedHistory }),
      [`${BB}/bsv/main/txs`]: () => ({ status: 500 }),
      [`${BB}/bsv/main/tx/hash/${TXID}`]: () => ({ body: wocTx }),
    })

    const result = await r.readAddresses(watch)

    expect(result.get(A1)!.outputs).toHaveLength(1)
    expect(calls.map((call) => call.url.replace(BB, ""))).toEqual([
      "/bsv/main/addresses/history/all",
      "/bsv/main/txs",
      `/bsv/main/tx/hash/${TXID}`,
    ])
  })

  it("reads the tip from its own summary route", async () => {
    const { reader: r } = bbOnly({ [`${BB}/stats/summary`]: () => ({ body: bbSummary }) })

    expect(await r.tip()).toEqual({ height: 905064, provider: "bananablocks" })
  })

  it("drops a key the service refuses and continues without it", async () => {
    let keyed = true
    const { fetch } = mockFetch({
      [`${BB}/stats/summary`]: (_url, init) => {
        const sent = (init.headers as any)?.authorization

        if (sent) {
          keyed = true
          return { status: 401, body: { error: "invalid key" } }
        }

        keyed = false
        return { body: bbSummary }
      },
    })
    const warn = jest.fn()
    const { reader: r } = reader({
      providers: [{ name: "bananablocks", baseUrl: BB, apiKey: "bb_live_x" }],
      fetch,
      logger: { warn },
    })

    expect(await r.tip()).toEqual({ height: 905064, provider: "bananablocks" })
    expect(keyed).toBe(false)
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("refused the configured key"))
  })
})

describe("WhatsOnChain and Bitails rate rules", () => {
  it("a 429 hands the batch to the next service in the same run", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ status: 429 }),
      [`${BB}/bsv/main/addresses/history/all`]: () => ({ body: [history(A1)] }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.readAddresses(watch)

    expect(result.get(A1)!.reportedBy).toEqual(["bananablocks"])
  })

  it("two runs in a row with a 429 cool the service down for a minute", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ status: 429 }),
      [`${BB}/bsv/main/addresses/history/all`]: () => ({ body: [history(A1)] }),
    })
    const { reader: r, time } = reader({ providers: [...all3], fetch })
    const wocCalls = () => calls.filter((call) => call.url.startsWith(WOC)).length

    await r.readAddresses(watch)
    r.beginRun()
    time.state.now += 15_000
    await r.readAddresses(watch)

    expect(wocCalls()).toBe(2)

    r.beginRun()
    time.state.now += 15_000
    await r.readAddresses(watch)

    expect(wocCalls()).toBe(2)

    r.beginRun()
    time.state.now += 61_000
    await r.readAddresses(watch)

    expect(wocCalls()).toBe(3)
  })

  it("keeps WhatsOnChain to one call a second across two readers on one database", async () => {
    const store = new MemoryStore()
    const time = clock()
    const { fetch, calls } = mockFetch({
      [`${WOC}/chain/info`]: () => ({ body: chainInfo }),
    })
    const make = () =>
      reader({ providers: [{ name: "whatsonchain", baseUrl: WOC }], fetch, store }, time).reader
    const first = make()
    const second = make()
    const stamps: number[] = []
    const original = fetch

    const timed = (async (...args: Parameters<typeof fetch>) => {
      stamps.push(Math.floor(time.state.now / 1000))
      return original(...args)
    }) as typeof fetch

    ;(first as any).entries[0].service.options.fetch = timed
    ;(second as any).entries[0].service.options.fetch = timed

    await first.tip()
    await second.tip()
    await first.tip()

    expect(calls).toHaveLength(3)
    expect(new Set(stamps).size).toBe(3)
    expect(time.state.slept.length).toBeGreaterThanOrEqual(2)
    expect(Math.max(...time.state.slept)).toBeLessThanOrEqual(1005)
  })

  it("paces Bitails at 41 calls an hour so its 1000 a day last the whole day", async () => {
    const store = new MemoryStore()
    const time = clock()
    const guard = new ServiceGuard("bitails", undefined, {
      store,
      now: time.now,
      sleep: async () => {
        time.state.now += 1000
      },
    })

    let granted = 0

    // 100 seconds inside one hour, one attempt a second.
    for (let i = 0; i < 100; i += 1) {
      try {
        await guard.gate()
        granted += 1
      } catch {
        // no room in the hour
      }

      time.state.now += 1000
    }

    expect(granted).toBe(41)
  })

  it("halves a Bitails batch the service refuses, down to single reads", async () => {
    const sizes: number[] = []
    const { fetch } = mockFetch({
      [`${BITAILS}/address/unspent/multi`]: (_url, init) => {
        const addresses = JSON.parse(String(init.body)).addresses as string[]

        sizes.push(addresses.length)

        return addresses.length > 5
          ? { status: 400, body: { error: "too many" } }
          : { body: addresses.map((address) => ({ address, unspent: [] })) }
      },
    })
    const { reader: r } = reader({
      providers: [{ name: "bitails", baseUrl: BITAILS, limits: { perSecond: 100, perDay: 100_000 } }],
      fetch,
    })
    const many = Array.from({ length: 20 }, (_, i) => ({ address: `addr${i}`, script: "00" }))

    const result = await r.readAddresses(many)

    expect(result.size).toBe(20)
    expect(sizes[0]).toBe(20)
    expect(sizes.filter((size) => size > 5)).toHaveLength(3)
  })

  it("reads the Bitails tip", async () => {
    const { fetch } = mockFetch({ [`${BITAILS}/network/info`]: () => ({ body: bitailsNetwork }) })
    const { reader: r } = reader({ providers: [{ name: "bitails", baseUrl: BITAILS }], fetch })

    expect(await r.tip()).toEqual({ height: 747778, provider: "bitails" })
  })

  it("treats an unspent entry without a block height as unconfirmed", async () => {
    const { fetch } = mockFetch({
      [`${BITAILS}/address/${A1}/unspent`]: () => ({
        body: { address: A1, unspent: [{ txid: "cc".repeat(32), vout: 1, satoshis: 700, time: 1, confirmations: 0 }] },
      }),
    })
    const { reader: r } = reader({ providers: [{ name: "bitails", baseUrl: BITAILS }], fetch })

    const result = await r.readAddresses(watch)

    expect(result.get(A1)!.outputs).toEqual([
      { txid: "cc".repeat(32), vout: 1, satoshis: 700, height: null },
    ])
  })
})

describe("confirmTransactions, the read for the capture gate", () => {
  const txid = "aa".repeat(32)
  const mined = (extra: any = {}) => ({
    ...tx(txid, [{ n: 0, sats: 1000, script: A1_SCRIPT }]),
    blockhash: "bb".repeat(32),
    blockheight: 700,
    confirmations: 3,
    ...extra,
  })
  const bitailsTx = (extra: any = {}) => ({
    txid,
    blockhash: "bb".repeat(32),
    blockheight: 700,
    confirmations: 3,
    outputs: [{ index: 0, satoshis: 1000, script: A1_SCRIPT, partialScript: false }],
    ...extra,
  })

  it("asks the first service again, even for a transaction the sweep already read, and stops at its answer", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ body: [history(A1, [{ tx_hash: txid, height: 700 }])] }),
      [`${WOC}/txs`]: () => ({ body: [mined()] }),
      [`${BB}/bsv/main/txs`]: () => ({ body: [mined({ confirmations: 4 })] }),
    })
    const { reader: r } = reader({
      providers: [
        { name: "whatsonchain", baseUrl: WOC },
        { name: "bananablocks", baseUrl: BB },
      ],
      fetch,
    })

    // The sweep fills the transaction cache of the shared reader.
    await r.readAddresses(watch)
    calls.length = 0

    const result = await r.confirmTransactions([txid])

    // The first service was read again by its own call: the cache gave nothing.
    expect(calls.map((call) => call.url)).toEqual([`${WOC}/txs`])
    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["whatsonchain"])
    expect(result.get(txid)![0].fact).toEqual({
      txid,
      height: 700,
      blockHash: "bb".repeat(32),
      confirmations: 3,
      vouts: [{ n: 0, satoshis: 1000, script: A1_SCRIPT }],
    })
  })

  it("stops once one service answered and asks no other", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/txs`]: () => ({ body: [mined()] }),
      [`${BB}/bsv/main/txs`]: () => ({ body: [mined()] }),
      [`${BITAILS}/tx/`]: () => ({ body: bitailsTx() }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)).toHaveLength(1)
    expect(calls.map((call) => call.url)).toEqual([`${WOC}/txs`])
  })

  it("asks the second service when the first leaves the transaction out of its answer, and takes its answer", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/txs`]: () => ({ body: [] }),
      [`${BB}/bsv/main/txs`]: () => ({ body: [mined({ confirmations: 4 })] }),
    })
    const { reader: r } = reader({
      providers: [
        { name: "whatsonchain", baseUrl: WOC },
        { name: "bananablocks", baseUrl: BB },
      ],
      fetch,
    })

    const result = await r.confirmTransactions([txid])

    expect(calls.map((call) => call.url)).toEqual([`${WOC}/txs`, `${BB}/bsv/main/txs`])
    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["bananablocks"])
    expect(result.get(txid)![0].fact.confirmations).toBe(4)
  })

  it("asks the second service when the first says not found", async () => {
    const { fetch } = mockFetch({
      [`${BITAILS}/tx/`]: () => ({ status: 404 }),
      [`${WOC}/txs`]: () => ({ body: [mined()] }),
    })
    const { reader: r } = reader({
      providers: [
        { name: "bitails", baseUrl: BITAILS },
        { name: "whatsonchain", baseUrl: WOC },
      ],
      fetch,
    })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["whatsonchain"])
  })

  it("does not count one host twice when two entries point at it", async () => {
    const { fetch } = mockFetch({
      [`${BB}/bsv/main/txs`]: () => ({ body: [mined()] }),
      [`${BITAILS}/tx/`]: () => ({ status: 404 }),
    })
    const { reader: r } = reader({
      providers: [
        { name: "whatsonchain", baseUrl: `${BB}/bsv/main` },
        { name: "bananablocks", baseUrl: BB },
      ],
      fetch,
    })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)).toHaveLength(1)
  })

  it("asks the second service when the first fails, and its answer decides", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/txs`]: () => ({ status: 500 }),
      [`${BB}/bsv/main/txs`]: () => ({ body: [mined()] }),
      [`${BITAILS}/tx/`]: () => ({ body: bitailsTx() }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["bananablocks"])
    expect(calls.some((call) => call.url.startsWith(BITAILS))).toBe(false)
  })

  it("goes on to Bitails when the others fail, reading its parsed transaction", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/txs`]: () => ({ status: 500 }),
      [`${BB}/bsv/main`]: () => ({ status: 502 }),
      [`${BITAILS}/tx/`]: () => ({ body: bitailsTx() }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["bitails"])
    expect(calls.at(-1)!.url).toBe(`${BITAILS}/tx/${txid}`)
    expect(result.get(txid)![0].fact).toEqual({
      txid,
      height: 700,
      blockHash: "bb".repeat(32),
      confirmations: 3,
      vouts: [{ n: 0, satoshis: 1000, script: A1_SCRIPT }],
    })
  })

  it("comes back with fewer than two answers when only one operator can answer", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: () => ({ body: [mined()] }),
      [`${BB}/bsv/main`]: () => ({ status: 502 }),
      [`${BITAILS}/tx/`]: () => ({ status: 404 }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)).toHaveLength(1)
  })

  it("reads 20 transactions per bulk call", async () => {
    const ids = Array.from({ length: 25 }, (_, i) => i.toString(16).padStart(64, "0"))
    const { fetch, calls } = mockFetch({
      [`${WOC}/txs`]: (_url, init) => ({
        body: JSON.parse(String(init.body)).txids.map((id: string) => ({ ...mined(), txid: id })),
      }),
    })
    const { reader: r } = reader({ providers: [{ name: "whatsonchain", baseUrl: WOC }], fetch })

    const result = await r.confirmTransactions(ids)

    expect(calls.map((call) => call.body.txids.length)).toEqual([20, 5])
    expect([...result.values()].every((answers) => answers.length === 1)).toBe(true)
  })

  it("treats a transaction missing from the answer, or an unconfirmed one, as read only for what it says", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: () => ({
        body: [{ ...tx(txid, [{ n: 0, sats: 1000, script: A1_SCRIPT }]) }],
      }),
    })
    const { reader: r } = reader({ providers: [{ name: "whatsonchain", baseUrl: WOC }], fetch })

    const result = await r.confirmTransactions([txid, "cc".repeat(32)])

    expect(result.get(txid)![0].fact.height).toBeNull()
    expect(result.get(txid)![0].fact.confirmations).toBeUndefined()
    expect(result.get("cc".repeat(32))).toEqual([])
  })

  it("does not take a Bitails output with a partial script as a match", async () => {
    const { fetch } = mockFetch({
      [`${BITAILS}/tx/`]: () => ({
        body: bitailsTx({ outputs: [{ index: 0, satoshis: 1000, script: A1_SCRIPT, partialScript: true }] }),
      }),
    })
    const { reader: r } = reader({ providers: [{ name: "bitails", baseUrl: BITAILS }], fetch })

    expect((await r.confirmTransactions([txid])).get(txid)![0].fact.vouts).toEqual([])
  })

  it("takes a Bitails transaction whose output list is marked partial as no answer, and asks the next service", async () => {
    const { fetch, calls } = mockFetch({
      [`${BITAILS}/tx/`]: () => ({ body: bitailsTx({ partialOutputs: true, outputs: [] }) }),
      [`${WOC}/txs`]: () => ({ body: [mined()] }),
      [`${BB}/bsv/main/txs`]: () => ({ body: [mined()] }),
    })
    const { reader: r } = reader({
      providers: [
        { name: "bitails", baseUrl: BITAILS },
        { name: "whatsonchain", baseUrl: WOC },
        { name: "bananablocks", baseUrl: BB },
      ],
      fetch,
    })

    const result = await r.confirmTransactions([txid])

    expect(calls[0].url).toBe(`${BITAILS}/tx/${txid}`)
    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["whatsonchain"])
  })

  it("counts the services that answered without a transaction, not those that failed", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: () => ({ body: [] }),
      [`${BB}/bsv/main`]: () => ({ status: 502 }),
      [`${BITAILS}/tx/`]: () => ({ status: 404 }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)).toEqual([])
    expect(result.silent).toEqual(new Map([[txid, 2]]))
  })

  it("reads Bitails one transaction per call inside its pacing", async () => {
    const { fetch, calls } = mockFetch({ [`${BITAILS}/tx/`]: () => ({ body: bitailsTx() }) })
    const { reader: r } = reader({ providers: [{ name: "bitails", baseUrl: BITAILS }], fetch })

    await r.confirmTransactions([txid])
    await r.confirmTransactions([txid])

    // Bitails is paced at 41 calls an hour: more than the allowance is not asked.
    expect(calls.length).toBeGreaterThanOrEqual(1)
    expect(calls.every((call) => call.url === `${BITAILS}/tx/${txid}`)).toBe(true)
  })

  it("falls back to single reads on the mirror when its bulk call fails", async () => {
    const { fetch, calls } = mockFetch({
      [`${BB}/bsv/main/txs`]: () => ({ status: 500 }),
      [`${BB}/bsv/main/tx/hash/`]: () => ({ body: mined() }),
    })
    const { reader: r } = reader({ providers: [{ name: "bananablocks", baseUrl: BB }], fetch })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)).toHaveLength(1)
    expect(calls.map((call) => call.url)).toEqual([`${BB}/bsv/main/txs`, `${BB}/bsv/main/tx/hash/${txid}`])
  })
})
