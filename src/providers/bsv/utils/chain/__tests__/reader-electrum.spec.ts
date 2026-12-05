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
import { PLUGIN_VERSION } from "../../version"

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

  it("reads ElectrumR first, then WhatsOnChain, and stops at two operators", async () => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/txs`]: () => ({ body: [restMined()] }),
      [`${BB}/bsv/main/txs`]: () => ({ body: [restMined()] }),
    })
    const { reader: r } = make({ providers: [...all3], electrum: { servers: [server.url] }, fetch })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["electrumr", "whatsonchain"])
    expect(calls.map((call) => call.url)).toEqual([`${WOC}/txs`])
    expect(result.get(txid)![0].fact).toMatchObject({ txid, height: 700, confirmations: 3 })
  })

  it("sends the client name and the version range", async () => {
    const { fetch } = mockFetch({ [`${WOC}/txs`]: () => ({ body: [restMined()] }) })
    const { reader: r } = make({ providers: [...all3], electrum: { servers: [server.url] }, fetch })

    await r.confirmTransactions([txid])

    expect(server.requests[0].params).toEqual([`medusa-plugin-bsv ${PLUGIN_VERSION}`, ["1.4", "1.4.2"]])
  })

  it("goes on with the services in their order when ElectrumR cannot be reached", async () => {
    const port = server.port

    await server.close()
    server = await startElectrum()

    const { fetch, calls } = mockFetch({
      [`${WOC}/txs`]: () => ({ body: [restMined()] }),
      [`${BB}/bsv/main/txs`]: () => ({ body: [restMined()] }),
    })
    const { reader: r } = make({
      providers: [...all3],
      electrum: { servers: [`ws://127.0.0.1:${port}`] },
      fetch,
    })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["whatsonchain", "bananablocks"])
    expect(calls).toHaveLength(2)
  })

  it("is one answer, not two, when it is the only one that can answer", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: () => ({ status: 500 }),
      [`${BB}/bsv/main`]: () => ({ status: 502 }),
      [`${BITAILS}/tx/`]: () => ({ status: 404 }),
    })
    const { reader: r } = make({ providers: [...all3], electrum: { servers: [server.url] }, fetch })

    const result = await r.confirmTransactions([txid])

    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["electrumr"])
  })

  it("lets ElectrumR and Bitails agree when both REST services with a shared cache are down", async () => {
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

    expect(result.get(txid)!.map((item) => item.operator)).toEqual(["electrumr", "bitails"])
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

  it("falls back to the services in order when ElectrumR stops answering", async () => {
    const { fetch } = mockFetch({
      [`${WOC}/txs`]: () => ({ body: [restMined()] }),
      [`${BB}/bsv/main/txs`]: () => ({ body: [restMined()] }),
    })
    const { reader: r } = make({ providers: [...all3], electrum: { servers: [server.url] }, fetch })

    server.state.mute = true
    r.beginRun()

    const first = await r.confirmTransactions([txid])

    expect(first.get(txid)!.map((item) => item.operator)).toEqual(["whatsonchain", "bananablocks"])
  })
})
