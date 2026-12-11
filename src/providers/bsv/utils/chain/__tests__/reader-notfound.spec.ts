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

describe("a transaction a service does not know or cannot read is left out", () => {
  it("leaves out WhatsOnChain's unknown record, a BananaBlocks unknown record and a Bitails 404", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: unknown,
      [`${BB}/bsv/main/txs`]: unknown,
      [`${BITAILS}/tx/`]: () => ({ status: 404 }),
    })
    const { reader: r } = reader({ providers: [...rest], fetch })
    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)).toEqual([])
    expect(result.silent!.get(txid)).toBe(3)
  })

  it("leaves out a Bitails answer that says its output list is partial", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: unknown,
      [`${BB}/bsv/main`]: () => ({ status: 503 }),
      [`${BITAILS}/tx/`]: () => ({ body: bitailsTx({ partialOutputs: true }) }),
    })
    const { reader: r } = reader({ providers: [...rest], fetch })
    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)).toEqual([])
  })

  it("still reads a Bitails answer with a full output list", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: unknown,
      [`${BB}/bsv/main`]: () => ({ status: 503 }),
      [`${BITAILS}/tx/`]: () => ({ body: bitailsTx() }),
    })
    const { reader: r } = reader({ providers: [...rest], fetch })
    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["bitails"])
  })
})

describe("ElectrumR is not read for transactions", () => {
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

  it("is left alone by every read of transactions, which keep to the REST services", async () => {
    const result = await make().confirmTransactions([txid])

    expect(server.requests.some((request) => request.method === "blockchain.transaction.get")).toBe(false)
    expect(result.get(txid)).toEqual([])
  })
})
