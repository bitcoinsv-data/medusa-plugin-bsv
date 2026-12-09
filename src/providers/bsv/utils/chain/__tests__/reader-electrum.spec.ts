import { MockElectrum, startElectrum } from "./mock-electrum"
import {
  A1,
  A1_SCRIPT,
  BB,
  BITAILS,
  mockFetch,
  reader,
  tx,
  WOC,
} from "./helpers"
import { scripthashForAddress } from "../../xpub"
import { ChainReader } from "../reader"

const txid = "aa".repeat(32)
const all3 = [
  { name: "whatsonchain", baseUrl: WOC },
  { name: "bananablocks", baseUrl: BB },
  { name: "bitails", baseUrl: BITAILS },
] as const
const restMined = () => ({
  ...tx(txid, [{ n: 0, sats: 1000, script: A1_SCRIPT }]),
  blockhash: "bb".repeat(32),
  blockheight: 700,
  confirmations: 3,
})
const electrumTx = (extra: object = {}) => ({
  txid,
  vout: [{ value: 0.00001, n: 0, scriptPubKey: { hex: A1_SCRIPT } }],
  blockhash: "bb".repeat(32),
  blockheight: 700,
  confirmations: 3,
  ...extra,
})

describe("the capture check with ElectrumR", () => {
  let server: MockElectrum
  const readers: ChainReader[] = []

  const make = (options: Parameters<typeof reader>[0]) => {
    const made = reader({
      electrumLink: { requestTimeoutMs: 400, connectTimeoutMs: 400 },
      ...options,
    })

    readers.push(made.reader)

    return made
  }

  beforeEach(async () => {
    server = await startElectrum()
    server.txs.set(txid, electrumTx())
  })

  afterEach(async () => {
    for (const item of readers.splice(0)) {
      item.close()
    }

    await server.close()
  })

  it("never reads ElectrumR for a capture: the services in chainProviders answer, in their order", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/txs`]: () => ({ body: [restMined()] }),
      [`${BB}/bsv/main/txs`]: () => ({ body: [restMined()] }),
    })
    const { reader: r } = make({ providers: [...all3], electrum: { servers: [server.url] }, fetch })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["whatsonchain", "bananablocks"])
    expect(calls).toHaveLength(2)
    expect(server.connections).toBe(0)
    expect(server.requests.some((request) => request.method === "blockchain.transaction.get")).toBe(false)
  })

  it("is one answer, not two, when only one service can answer", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: () => ({ status: 500 }),
      [`${BB}/bsv/main`]: () => ({ status: 502 }),
      [`${BITAILS}/tx/`]: () => ({
        body: {
          txid,
          blockhash: "bb".repeat(32),
          blockheight: 700,
          confirmations: 3,
          outputs: [{ index: 0, satoshis: 1000, script: A1_SCRIPT, partialScript: false }],
        },
      }),
    })
    const { reader: r } = make({ providers: [...all3], electrum: { servers: [server.url] }, fetch })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["bitails"])
  })

  it("reads an address it announced there first, and never reads it in the sweep", async () => {
    server.history.set(scripthashForAddress(A1), [{ tx_hash: txid, height: 700 }])

    const { fetch } = mockFetch({ [`${WOC}/addresses/history/all`]: () => ({ body: [] }) })
    const { reader: r } = make({
      providers: [{ name: "whatsonchain", baseUrl: WOC }],
      electrum: { servers: [server.url] },
      fetch,
    })

    await r.readAddresses([{ address: A1, script: A1_SCRIPT }])
    expect(server.connections).toBe(0)

    const seen = await r.readAddresses([{ address: A1, script: A1_SCRIPT }], { electrumFirst: true })

    expect(seen.get(A1)?.reportedBy).toEqual(["electrumr"])
  })

  it("stays out of the sweep: addresses, tip and the issuance check never go to ElectrumR", async () => {
    server.history.set(scripthashForAddress(A1), [{ tx_hash: txid, height: 700 }])

    const { fetch } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ body: [] }),
      [`${WOC}/chain/info`]: () => ({ body: { blocks: 700 } }),
    })
    const { reader: r } = make({
      providers: [{ name: "whatsonchain", baseUrl: WOC }],
      electrum: { servers: [server.url] },
      fetch,
    })

    expect(r.order).toEqual(["whatsonchain"])
    await r.readAddresses([{ address: A1, script: A1_SCRIPT }])
    await r.tip()
    await r.addressHistory([A1])

    expect(server.connections).toBe(0)
  })

  it("never connects unless the reader was given the option", async () => {
    const { fetch } = mockFetch({ [`${WOC}/txs`]: () => ({ body: [restMined()] }) })
    const { reader: r } = make({ providers: [{ name: "whatsonchain", baseUrl: WOC }], fetch })

    await r.confirmTransactions([txid])
    expect(server.connections).toBe(0)
  })


})
