/**
 * The issuance check: whether an address already has transactions, decided
 * only from the services' transaction history, never from a used flag.
 */
import confirmedHistory from "../../__fixtures__/woc-history-all-confirmed.json"
import unconfirmedHistory from "../../__fixtures__/woc-history-all-unconfirmed.json"
import bitailsHistory from "../../__fixtures__/bitails-history.json"
import { BitailsClient } from "../bitails-client"
import { A1, A2, BB, BITAILS, Handler, mockFetch, reader, WOC } from "./helpers"

const TX = "aa".repeat(32)
const all3 = [
  { name: "whatsonchain", baseUrl: WOC },
  { name: "bananablocks", baseUrl: BB },
  { name: "bitails", baseUrl: BITAILS },
] as const
const MANY = Array.from({ length: 20 }, (_, i) => `addr${i}`)

const empty = (address: string) => ({
  address,
  script: "",
  unconfirmed: { result: [], error: "" },
  confirmed: { result: [], error: "" },
})
const listed = (address: string) => ({
  ...empty(address),
  confirmed: { result: [{ tx_hash: TX, height: 900_000 }], error: "" },
})
/** A bulk history answer built per address asked. */
const bulk =
  (entry: (address: string) => unknown, headers?: Record<string, string>): Handler =>
  (_url, init) => ({
    body: (JSON.parse(String(init.body)).addresses as string[]).map(entry),
    headers,
  })
const asked = (calls: { url: string; body?: any }[], url: string) =>
  calls.filter((call) => call.url === url).map((call) => call.body.addresses)

describe("issuance check with WhatsOnChain and the BananaBlocks mirror", () => {
  it("a confirmed transaction in the bulk history means the address was used", async () => {
    const { fetch, calls } = mockFetch({ [`${WOC}/addresses/history/all`]: () => ({ body: confirmedHistory }) })
    const { reader: r } = reader({ providers: [...all3], fetch })

    expect(await r.addressHistory([A1])).toEqual(new Map([[A1, { used: true, operator: "whatsonchain" }]]))
    expect(calls.map((call) => [call.method, call.url])).toEqual([["POST", `${WOC}/addresses/history/all`]])
  })

  it("an unconfirmed transaction means the address was used", async () => {
    const { fetch } = mockFetch({ [`${WOC}/addresses/history/all`]: () => ({ body: unconfirmedHistory }) })
    const { reader: r } = reader({ providers: [...all3], fetch })

    expect((await r.addressHistory([A1])).get(A1)).toEqual({ used: true, operator: "whatsonchain" })
  })

  it("both halves empty: no history", async () => {
    const { fetch } = mockFetch({ [`${WOC}/addresses/history/all`]: bulk(empty) })
    const { reader: r } = reader({ providers: [...all3], fetch })

    expect((await r.addressHistory([A1])).get(A1)).toEqual({ used: false, operator: "whatsonchain" })
  })

  it("a half that says Not Found with nothing listed counts as empty", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/addresses/history/all`]: bulk((address) => ({
        address,
        unconfirmed: { result: [], error: "" },
        confirmed: { error: "Not Found" },
      })),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    expect((await r.addressHistory([A1])).get(A1)).toEqual({ used: false, operator: "whatsonchain" })
  })

  it("Not Found on both halves with nothing listed is a final answer: the mirror is not asked", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: bulk((address) => ({
        address,
        unconfirmed: { error: "Not Found" },
        confirmed: { error: "Not Found" },
      })),
      [`${BB}/bsv/main/addresses/history/all`]: bulk(listed),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    expect((await r.addressHistory([A1])).get(A1)).toEqual({ used: false, operator: "whatsonchain" })
    expect(calls.map((call) => call.url)).toEqual([`${WOC}/addresses/history/all`])
  })

  const unclear: [string, Handler][] = [
    ["an answer that is not a list", () => ({ body: { error: "something" } })],
    ["no entry for the address", () => ({ body: [] })],
    ["an error with nothing listed", bulk((address) => ({ ...empty(address), confirmed: { result: [], error: "internal error" } }))],
    ["a missing half", bulk((address) => ({ address, confirmed: { result: [], error: "" } }))],
    ["an entry that is not a transaction", bulk((address) => ({ ...empty(address), confirmed: { result: [{ tx_hash: "zz", height: 5 }], error: "" } }))],
    ["a confirmed entry without a height", bulk((address) => ({ ...empty(address), confirmed: { result: [{ tx_hash: TX }], error: "" } }))],
    ["the address listed twice", (_url, init) => ({ body: [...bulk(listed)(_url, init).body as unknown[], ...bulk(empty)(_url, init).body as unknown[]] })],
    ["a plain text answer", () => ({ body: "Not Found" })],
  ]

  it.each(unclear)("%s is no answer: the next service is asked", async (_name, handler) => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: handler,
      [`${BB}/bsv/main/addresses/history/all`]: bulk(empty),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    expect((await r.addressHistory([A1])).get(A1)).toEqual({ used: false, operator: "bananablocks" })
    expect(asked(calls, `${BB}/bsv/main/addresses/history/all`)).toEqual([[A1]])
  })

  it("the mirror's mempool half it cannot vouch for, with nothing confirmed, goes to the next service", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ status: 500 }),
      [`${BB}/bsv/main/addresses/history/all`]: bulk(empty, { "X-BB-Unconfirmed-Reliable": "false" }),
      [`${BITAILS}/address/${A1}/history`]: () => ({ body: [{ address: A1, histories: [] }] }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    expect((await r.addressHistory([A1])).get(A1)).toEqual({ used: false, operator: "bitails" })
  })

  it("the mirror's tracker not ready, with nothing confirmed, goes to the next service", async () => {
    const { fetch } = mockFetch({
      [`${BB}/bsv/main/addresses/history/all`]: bulk((address) => ({
        ...empty(address),
        unconfirmed: { result: [], error: "unconfirmed balance unavailable: mempool tracker not ready; retry shortly" },
      })),
      [`${BITAILS}/address/${A1}/history`]: () => ({ body: [{ address: A1, histories: [] }] }),
    })
    const { reader: r } = reader({ providers: [all3[1], all3[2]], fetch })

    expect((await r.addressHistory([A1])).get(A1)).toEqual({ used: false, operator: "bitails" })
  })

  it("a confirmed transaction counts even when the mirror cannot vouch for its mempool half", async () => {
    const { fetch } = mockFetch({
      [`${BB}/bsv/main/addresses/history/all`]: bulk(listed, { "X-BB-Unconfirmed-Reliable": "false" }),
    })
    const { reader: r } = reader({ providers: [all3[1]], fetch })

    expect((await r.addressHistory([A1])).get(A1)).toEqual({ used: true, operator: "bananablocks" })
  })

  it("a truncated mempool list that still lists a transaction means the address was used", async () => {
    const { fetch } = mockFetch({
      [`${BB}/bsv/main/addresses/history/all`]: bulk((address) => ({
        ...empty(address),
        unconfirmed: { result: [{ tx_hash: TX }], error: "truncated" },
      })),
    })
    const { reader: r } = reader({ providers: [all3[1]], fetch })

    expect((await r.addressHistory([A1])).get(A1)).toEqual({ used: true, operator: "bananablocks" })
  })

  it("looks ahead: 20 addresses in one call", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: bulk((address) => (["addr0", "addr1", "addr2"].includes(address) ? listed(address) : empty(address))),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.addressHistory(MANY)

    expect(calls).toHaveLength(1)
    expect(calls[0].body.addresses).toEqual(MANY)
    expect([0, 1, 2, 3].map((i) => result.get(`addr${i}`)?.used)).toEqual([true, true, true, false])
  })

  it("asks the next service only for unanswered addresses before the first one with no history", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: bulk((address) =>
        address === "addr1" ? listed(address) : address === "addr0" || address === "addr2" ? { address } : empty(address)
      ),
      [`${BB}/bsv/main/addresses/history/all`]: bulk(listed),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.addressHistory(MANY)

    expect(asked(calls, `${BB}/bsv/main/addresses/history/all`)).toEqual([["addr0", "addr2"]])
    expect(result.get("addr0")).toEqual({ used: true, operator: "bananablocks" })
    expect(result.get("addr1")).toEqual({ used: true, operator: "whatsonchain" })
    expect(result.get("addr3")).toEqual({ used: false, operator: "whatsonchain" })
  })

  it("no service can answer: the address has no answer, so it is handed out", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ status: 500 }),
      [`${BB}/bsv/main/addresses/history/all`]: () => ({ body: "garbage" }),
      [`${BITAILS}/address/`]: () => ({ body: { unexpected: true } }),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    expect(await r.addressHistory([A1, A2])).toEqual(new Map())
  })

  it("never asks a used flag, even one that says true for every address", async () => {
    const { fetch, calls } = mockFetch({
      // What WhatsOnChain can answer for addresses with no transactions.
      [`${WOC}/address/`]: () => ({ body: true }),
      [`${BB}/bsv/main/address/`]: () => ({ body: true }),
      [`${BITAILS}/address/${A1}/details`]: () => ({ body: { firstSeen: { txid: TX } } }),
      [`${WOC}/addresses/history/all`]: bulk(empty),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    expect((await r.addressHistory([A1])).get(A1)).toEqual({ used: false, operator: "whatsonchain" })
    expect(calls.some((call) => /\/used$|\/details$/.test(call.url))).toBe(false)
  })
})

describe("issuance check with Bitails", () => {
  it("reads one address at a time and stops at the first one with no history", async () => {
    const { fetch, calls } = mockFetch({
      [`${BITAILS}/address/${A1}/history`]: () => ({ body: bitailsHistory }),
      [`${BITAILS}/address/${A2}/history`]: () => ({ body: [{ address: A2, scripthash: "x", histories: [] }] }),
    })
    const { reader: r } = reader({ providers: [all3[2]], fetch })

    const result = await r.addressHistory([A1, A2, "addr2"])

    expect(result).toEqual(
      new Map([
        [A1, { used: true, operator: "bitails" }],
        [A2, { used: false, operator: "bitails" }],
      ])
    )
    expect(calls.map((call) => call.url)).toEqual([
      `${BITAILS}/address/${A1}/history?limit=1`,
      `${BITAILS}/address/${A2}/history?limit=1`,
    ])
  })

  it("with Bitails first, an empty history is a final answer: WhatsOnChain is not asked", async () => {
    const { fetch, calls } = mockFetch({
      [`${BITAILS}/address/${A1}/history`]: () => ({ body: [{ address: A1, histories: [] }] }),
      [`${WOC}/addresses/history/all`]: bulk(listed),
    })
    const { reader: r } = reader({ providers: [all3[2], all3[0]], fetch })

    expect(await r.addressHistory([A1])).toEqual(new Map([[A1, { used: false, operator: "bitails" }]]))
    expect(calls.map((call) => call.url)).toEqual([`${BITAILS}/address/${A1}/history?limit=1`])
  })

  it("a 404 counts as no history", async () => {
    const { fetch } = mockFetch({ [`${BITAILS}/address/${A1}/history`]: () => ({ status: 404, body: "Not Found" }) })
    const { reader: r } = reader({ providers: [all3[2]], fetch })

    expect((await r.addressHistory([A1])).get(A1)).toEqual({ used: false, operator: "bitails" })
  })

  const unclear: [string, unknown][] = [
    ["an answer without a history list", [{ address: A1 }]],
    ["an answer about another address", [{ address: A2, histories: [{ txid: TX }] }]],
    ["an entry that is not a transaction", [{ address: A1, histories: [{ txid: 5 }] }]],
    ["a plain text answer", "error"],
  ]

  it.each(unclear)("%s is no answer, and the reading stops there", async (_name, body) => {
    const { fetch, calls } = mockFetch({ [`${BITAILS}/address/`]: () => ({ body }) })
    const { reader: r } = reader({ providers: [all3[2]], fetch })

    expect(await r.addressHistory([A1, "addr1"])).toEqual(new Map())
    expect(calls).toHaveLength(1)
  })
})

describe("issuance check with Bitails when a later call fails", () => {
  const used: Handler = () => ({ body: bitailsHistory })
  const failures: [string, Handler, { perDay: number } | undefined][] = [
    ["a 429", () => ({ status: 429 }), undefined],
    ["a 500", () => ({ status: 500 }), undefined],
    [
      "no answer",
      () => {
        throw new Error("socket hang up")
      },
      undefined,
    ],
    // 24 a day is 1 an hour: the second call finds no room.
    ["no room in the hourly window", () => ({ body: [{ address: A2, histories: [] }] }), { perDay: 24 }],
  ]

  it.each(failures)("%s keeps the address Bitails already listed as used", async (name, failing, limits) => {
    const { fetch, calls } = mockFetch({
      [`${BITAILS}/address/${A1}/history`]: used,
      [`${BITAILS}/address/${A2}/history`]: failing,
    })
    const { reader: r } = reader({ providers: [{ ...all3[2], limits }], fetch })

    const result = await r.addressHistory([A1, A2, "addr2"])

    expect(result).toEqual(new Map([[A1, { used: true, operator: "bitails" }]]))
    expect(calls.map((call) => call.url)).toEqual([
      `${BITAILS}/address/${A1}/history?limit=1`,
      ...(name.startsWith("no room") ? [] : [`${BITAILS}/address/${A2}/history?limit=1`]),
    ])
  })

  it("the addresses after the one Bitails could not answer go to the next service", async () => {
    const { fetch, calls } = mockFetch({
      [`${BITAILS}/address/${A1}/history`]: used,
      [`${BITAILS}/address/${A2}/history`]: () => ({ status: 500 }),
      [`${WOC}/addresses/history/all`]: bulk(empty),
    })
    const { reader: r } = reader({ providers: [all3[2], all3[0]], fetch })

    const result = await r.addressHistory([A1, A2])

    expect(result.get(A1)).toEqual({ used: true, operator: "bitails" })
    expect(result.get(A2)).toEqual({ used: false, operator: "whatsonchain" })
    expect(asked(calls, `${WOC}/addresses/history/all`)).toEqual([[A2]])
  })

  it("a 409 asks again only for the address being read", async () => {
    let refused = false
    const { fetch, calls } = mockFetch({
      [`${BITAILS}/address/${A1}/history`]: used,
      [`${BITAILS}/address/${A2}/history`]: () => {
        if (!refused) {
          refused = true

          return { status: 409 }
        }

        return { body: [{ address: A2, histories: [] }] }
      },
    })
    const { reader: r } = reader({ providers: [all3[2]], fetch })

    const result = await r.addressHistory([A1, A2])

    expect(result.get(A1)).toEqual({ used: true, operator: "bitails" })
    expect(result.get(A2)).toEqual({ used: false, operator: "bitails" })
    expect(calls.map((call) => call.url)).toEqual([
      `${BITAILS}/address/${A1}/history?limit=1`,
      `${BITAILS}/address/${A2}/history?limit=1`,
      `${BITAILS}/address/${A2}/history?limit=1`,
    ])
  })

  it("the client given several addresses keeps what it read when a later call fails", async () => {
    const { fetch } = mockFetch({
      [`${BITAILS}/address/${A1}/history`]: used,
      [`${BITAILS}/address/${A2}/history`]: () => ({ status: 429 }),
    })
    const hooks = { gate: async () => undefined, observe: async () => undefined }
    const client = new BitailsClient({ baseUrl: BITAILS, fetch, hooks, timeoutMs: 1000 })

    expect(await client.history([A1, A2])).toEqual(new Map([[A1, true]]))
    await expect(client.history([A2, A1])).rejects.toMatchObject({ status: 429 })
  })
})

describe("second opinion", () => {
  it("leaves out the services named, and asks the others", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: bulk(listed),
      [`${BB}/bsv/main/addresses/history/all`]: bulk(empty),
    })
    const { reader: r } = reader({ providers: [...all3], fetch })

    const result = await r.addressHistory([A1], { notFrom: ["whatsonchain"] })

    expect(result.get(A1)).toEqual({ used: false, operator: "bananablocks" })
    expect(calls.some((call) => call.url.startsWith(WOC))).toBe(false)
  })

  it("leaves out a service on the same endpoint as one named: it is the same operator", async () => {
    const { fetch, calls } = mockFetch({
      [`${BB}/bsv/main/addresses/history/all`]: bulk(listed),
      [`${BITAILS}/address/${A1}/history`]: () => ({ body: [{ address: A1, histories: [] }] }),
    })
    const { reader: r } = reader({
      providers: [{ name: "whatsonchain", baseUrl: `${BB}/bsv/main` }, all3[1], all3[2]],
      fetch,
    })

    const result = await r.addressHistory([A1], { notFrom: ["bananablocks"] })

    expect(result.get(A1)).toEqual({ used: false, operator: "bitails" })
    expect(calls.map((call) => call.url)).toEqual([`${BITAILS}/address/${A1}/history?limit=1`])
  })
})
