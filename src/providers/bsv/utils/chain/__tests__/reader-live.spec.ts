import { MockElectrum, startElectrum } from "./mock-electrum"
import { A1, A1_SCRIPT, mockFetch, reader, WOC } from "./helpers"
import { ElectrumClient } from "../electrum-client"
import { scripthashForAddress } from "../../xpub"
import { ChainReader } from "../reader"

const txid = "aa".repeat(32)
const electrumTx = {
  txid,
  vout: [{ value: 0.00001, n: 0, scriptPubKey: { hex: A1_SCRIPT } }],
}

describe("reads for a live notice", () => {
  let server: MockElectrum
  const readers: ChainReader[] = []
  const clients: ElectrumClient[] = []

  beforeEach(async () => {
    server = await startElectrum()
    server.txs.set(txid, electrumTx)
    server.history.set(scripthashForAddress(A1), [{ tx_hash: txid, height: 0 }])
  })

  afterEach(async () => {
    readers.splice(0).forEach((item) => item.close())
    clients.splice(0).forEach((item) => item.close())
    await server.close()
  })

  const make = (extra: Parameters<typeof reader>[0] = {}) => {
    const { fetch, calls } = mockFetch({
      [`${WOC}/addresses/history/all`]: () => ({ body: [] }),
    })
    const made = reader({
      providers: [{ name: "whatsonchain", baseUrl: WOC }],
      electrum: { servers: [server.url] },
      electrumLink: { requestTimeoutMs: 400, connectTimeoutMs: 400 },
      fetch,
      ...extra,
    })

    readers.push(made.reader)

    return { reader: made.reader, calls }
  }

  it("asks ElectrumR first, and only that server when it can answer", async () => {
    const { reader: r, calls } = make()
    const result = await r.readAddresses([{ address: A1, script: A1_SCRIPT }], { electrumFirst: true })

    expect(result.get(A1)).toEqual({
      outputs: [{ txid, vout: 0, satoshis: 1000, height: null }],
      reportedBy: ["electrumr"],
      complete: true,
    })
    expect(calls).toHaveLength(0)
  })

  it("the sweep still never asks ElectrumR", async () => {
    const { reader: r, calls } = make()
    const result = await r.readAddresses([{ address: A1, script: A1_SCRIPT }])

    expect(result.get(A1)).toEqual({ outputs: [], reportedBy: ["whatsonchain"], complete: false })
    expect(calls).toHaveLength(1)
    expect(server.requests.some((item) => item.method.startsWith("blockchain.scripthash"))).toBe(false)
  })

  it("goes on with the services in order when ElectrumR cannot read the address", async () => {
    server.fail.set("blockchain.scripthash.get_history", { code: 2, message: "busy" })

    const { reader: r, calls } = make()
    const result = await r.readAddresses([{ address: A1, script: A1_SCRIPT }], { electrumFirst: true })

    expect(calls).toHaveLength(1)
    expect(result.get(A1)!.reportedBy).toContain("whatsonchain")
  })

  it("reads over the live line's own link while it is up, so one process keeps one link", async () => {
    const live = new ElectrumClient({ url: server.url, clientName: "test", requestTimeoutMs: 400 })

    clients.push(live)
    await live.connect()
    expect(server.connections).toBe(1)

    const { reader: r } = make({ electrumShared: () => live })

    await r.readAddresses([{ address: A1, script: A1_SCRIPT }], { electrumFirst: true })
    await r.confirmTransactions([txid])
    expect(server.connections).toBe(1)

    // The line is down in this process: reads use the other services and open no link of their own.
    live.close()
    const result = await r.readAddresses([{ address: A1, script: A1_SCRIPT }], { electrumFirst: true })

    expect(result.get(A1)!.reportedBy).not.toContain("electrumr")
    expect(server.connections).toBe(1)
  })

  it("with no live line up in this process, skips ElectrumR quietly: one debug line an hour, no warning", async () => {
    const logger = { warn: jest.fn(), info: jest.fn(), debug: jest.fn() }
    const time = { value: Date.UTC(2026, 11, 3, 12) }
    const { reader: r } = make({ electrumShared: () => undefined, logger, now: () => time.value })
    const runs = async (count: number) => {
      for (let run = 0; run < count; run += 1) {
        r.beginRun()
        await r.readAddresses([{ address: A1, script: A1_SCRIPT }], { electrumFirst: true })
        await r.confirmTransactions([txid])
        time.value += 15_000
      }
    }

    await runs(3)

    expect(server.connections).toBe(0)
    expect(logger.warn.mock.calls.filter(([text]) => /electrum/i.test(String(text)))).toHaveLength(0)
    expect(logger.info).not.toHaveBeenCalled()
    expect(logger.debug).toHaveBeenCalledTimes(1)
    expect(logger.debug.mock.calls[0][0]).toBe(
      "ElectrumR is read only by the process that holds the live line while its link is up; this check uses the other data services."
    )
    expect(logger.debug.mock.calls[0][0]).not.toMatch(/another process/)

    // An hour later it is said once more.
    time.value += 3_600_000
    await runs(2)
    expect(logger.debug).toHaveBeenCalledTimes(2)
  })
})
