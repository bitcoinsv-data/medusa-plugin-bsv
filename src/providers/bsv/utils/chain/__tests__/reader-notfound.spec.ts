import { MockElectrum, startElectrum } from "./mock-electrum"
import { A1_SCRIPT, BB, BITAILS, mockFetch, reader, WOC } from "./helpers"
import { ChainReader } from "../reader"

const txid = "aa".repeat(32)
const unknown = () => ({ body: [{ txid, error: "unknown" }] })
const bitailsTx = (extra: object = {}) => ({
  txid,
  blockhash: "bb".repeat(32),
  blockheight: 700,
  confirmations: 3,
  outputs: [{ index: 0, satoshis: 1000, script: A1_SCRIPT, partialScript: false }],
  ...extra,
})
const rest = [
  { name: "whatsonchain", baseUrl: WOC },
  { name: "bananablocks", baseUrl: BB },
  { name: "bitails", baseUrl: BITAILS },
] as const

describe("only an explicit not-found answer counts as not found", () => {
  it("counts two services that say the transaction is unknown, and a 404", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: unknown,
      [`${BB}/bsv/main/txs`]: unknown,
      [`${BITAILS}/tx/`]: () => ({ status: 404 }),
    })
    const { reader: r } = reader({ providers: [...rest], fetch })
    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)).toEqual([])
    expect(result.notFound!.get(txid)).toBe(3)
  })

  it("does not count a rate-limited service, a failing one or a record that cannot be read", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: () => ({ body: [{ txid, vout: "garbage" }] }),
      [`${BB}/bsv/main`]: () => ({ status: 429, headers: { "retry-after": "30" } }),
      [`${BITAILS}/tx/`]: () => ({ status: 500 }),
    })
    const { reader: r } = reader({ providers: [...rest], fetch })
    const result = await r.confirmTransactions([txid])

    expect(result.notFound!.get(txid) ?? 0).toBe(0)
  })

  it("does not count a Bitails answer that says its output list is partial", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: unknown,
      [`${BB}/bsv/main`]: () => ({ status: 503 }),
      [`${BITAILS}/tx/`]: () => ({ body: bitailsTx({ partialOutputs: true }) }),
    })
    const { reader: r } = reader({ providers: [...rest], fetch })
    const result = await r.confirmTransactions([txid])

    expect(result.notFound!.get(txid)).toBe(1)
    expect(result.get(txid)).toEqual([])
  })

  it("counts one service once when it is listed twice", async () => {
    const { fetch } = mockFetch({ [`${WOC}/txs`]: unknown })
    const { reader: r } = reader({
      providers: [
        { name: "whatsonchain", baseUrl: WOC },
        { name: "whatsonchain", baseUrl: WOC },
      ],
      fetch,
    })
    const result = await r.confirmTransactions([txid])

    expect(result.notFound!.get(txid)).toBe(1)
  })
})

describe("ElectrumR and not found", () => {
  let server: MockElectrum
  const readers: ChainReader[] = []

  beforeEach(async () => {
    server = await startElectrum()
  })

  afterEach(async () => {
    for (const item of readers.splice(0)) {
      item.close()
    }

    await server.close()
  })

  const make = () => {
    const { fetch } = mockFetch({ [`${WOC}/txs`]: unknown })
    const made = reader({
      providers: [{ name: "whatsonchain", baseUrl: WOC }],
      electrum: { servers: [server.url] },
      electrumLink: { requestTimeoutMs: 400, connectTimeoutMs: 400 },
      fetch,
    })

    readers.push(made.reader)

    return made.reader
  }

  it("counts its \"No such mempool or blockchain transaction\" answer", async () => {
    const result = await make().confirmTransactions([txid])

    expect(result.notFound!.get(txid)).toBe(2)
  })

  it("is left alone by the follow-up reads of settled payments, which keep to the REST services", async () => {
    const result = await make().confirmTransactions([txid], { withoutElectrum: true })

    expect(server.requests.some((request) => request.method === "blockchain.transaction.get")).toBe(false)
    expect(result.notFound!.get(txid)).toBe(1)
  })

  it("does not count a busy error", async () => {
    server.fail.set("blockchain.transaction.get", { code: 2, message: "daemon error: busy" })

    const result = await make().confirmTransactions([txid])

    expect(result.notFound!.get(txid)).toBe(1)
  })
})
