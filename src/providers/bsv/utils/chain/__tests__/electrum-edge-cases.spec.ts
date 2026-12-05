import { WebSocketServer } from "ws"

import { MemoryStore } from "../../../../../modules/bsv-payment/__tests__/memory-store"
import { bsvDecimalToSatoshis } from "../../amounts"
import { ElectrumService } from "../electrum-service"
import { ServiceGuard } from "../guard"
import { ClientHooks } from "../types"
import { BB, clock, mockFetch, reader, WOC } from "./helpers"
import { MockElectrum, startElectrum } from "./mock-electrum"

const ADDRESS = "12c6DSiU4Rq3P4ZxziKxzrL5LmMBrzjrJX"
const SCRIPT = "76a914119b098e2e980a229e139a9ed01a469e518e6f2688ac"
const HASH = "55f4cd3dabddd62707b374f69f66b97f5f53dac5b204bd6c09dcad39b54862d1"
const OTHER_SCRIPT = "76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac"
const BLOCK_HASH = "00000000839a8e6886ab5951d76f411475428afc90947ee320161bbf18eb6048"
const PAYMENT = "ab".repeat(32)

function mined(txid: string, outs: { n: number; coins: number; script: string }[]) {
  return {
    txid,
    hash: txid,
    vin: [],
    vout: outs.map((out) => ({ value: out.coins, n: out.n, scriptPubKey: { hex: out.script } })),
    blockhash: BLOCK_HASH,
    confirmations: 3,
    blockheight: 977_766,
  }
}

describe("ElectrumR edge cases", () => {
  let server: MockElectrum
  const services: ElectrumService[] = []
  const hooks: ClientHooks = { gate: async () => {}, observe: async () => {}, coolDown: jest.fn(async () => {}) }

  const make = (options: { hooks?: ClientHooks; servers?: string[] } = {}) => {
    const service = new ElectrumService({
      servers: options.servers ?? [server.url],
      hooks: options.hooks ?? hooks,
      client: { requestTimeoutMs: 500, connectTimeoutMs: 500 },
    })

    services.push(service)

    return service
  }

  beforeEach(async () => {
    server = await startElectrum()
  })

  afterEach(async () => {
    for (const service of services.splice(0)) {
      service.close()
    }

    await server.close()
  })

  describe("a payment whose transaction also has a large change output", () => {
    // An exchange withdrawal: 0.001 BSV to the shop, 16,384.1 BSV back to the exchange.
    beforeEach(() => {
      server.history.set(HASH, [{ tx_hash: PAYMENT, height: 977_766 }])
      server.txs.set(
        PAYMENT,
        mined(PAYMENT, [
          { n: 0, coins: 0.001, script: SCRIPT },
          { n: 1, coins: 16384.1, script: OTHER_SCRIPT },
        ])
      )
    })

    it("converts an 8-decimal amount of 8,192 BSV or more", () => {
      expect(bsvDecimalToSatoshis(16384.1)).toBe(1_638_410_000_000)
    })

    it("is still a fact for the capture check", async () => {
      const facts = await make().readTransactions([PAYMENT])

      expect(facts).toHaveLength(1)
      expect(facts[0].vouts).toContainEqual({ n: 0, satoshis: 100_000, script: SCRIPT })
    })

    it("is still read from the address history", async () => {
      const [seen] = await make().readAddresses([{ address: ADDRESS, script: SCRIPT }])

      expect(seen.outputs).toEqual([{ txid: PAYMENT, vout: 0, satoshis: 100_000, height: 977_766 }])
    })
  })

  it("does not use up the 40 a minute window on a read it cannot send", async () => {
    const store = new MemoryStore()
    const time = clock(Date.UTC(2026, 11, 3, 12, 0, 0, 0))
    const guard = new ServiceGuard("electrumr", undefined, { store, now: time.now, sleep: time.sleep })
    const service = make({ hooks: guard.hooks() })
    const many = Array.from({ length: 41 }, (_, index) => index.toString(16).padStart(64, "0"))

    server.txs.set(PAYMENT, mined(PAYMENT, [{ n: 0, coins: 0.001, script: SCRIPT }]))

    // 41 transactions do not fit in one minute's window.
    await service.readTransactions(many).catch(() => undefined)
    expect(server.requests.filter((request) => request.method === "blockchain.transaction.get")).toHaveLength(0)

    // Nothing was sent, so a one transaction read in the same minute still has room.
    const facts = await service.readTransactions([PAYMENT])

    expect(facts.map((fact) => fact.txid)).toEqual([PAYMENT])
  })

  describe("a server that refuses every request with -32000, server.version too", () => {
    // The ElectrumR guide, Limits: "its cost stays with its address", so a new link starts refused.
    let refusing: WebSocketServer
    let links = 0
    const url = () => `ws://127.0.0.1:${(refusing.address() as { port: number }).port}`

    beforeEach(async () => {
      links = 0
      refusing = new WebSocketServer({ host: "127.0.0.1", port: 0 })
      await new Promise<void>((resolve) => refusing.on("listening", () => resolve()))
      refusing.on("connection", (socket) => {
        links += 1
        socket.on("message", (data) => {
          const { id } = JSON.parse(data.toString())

          socket.send(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32000, message: "Rate limit exceeded" } }))
        })
      })
    })

    afterEach(async () => {
      for (const client of refusing.clients) {
        client.terminate()
      }

      await new Promise<void>((resolve) => refusing.close(() => resolve()))
    })

    it("cools the service down for a minute", async () => {
      const coolDown = jest.fn(async () => {})
      const service = make({ servers: [url()], hooks: { gate: async () => {}, observe: async () => {}, coolDown } })

      await expect(service.readTransactions([PAYMENT])).rejects.toMatchObject({ kind: "cooldown" })
      expect(coolDown).toHaveBeenCalledWith(60)
    })

    it("is not asked again in the same run: two settling rows open one refused link, not two", async () => {
      const { reader: r } = reader({
        providers: [
          { name: "whatsonchain", baseUrl: WOC },
          { name: "bananablocks", baseUrl: BB },
        ],
        electrum: { servers: [url()] },
        electrumLink: { requestTimeoutMs: 400, connectTimeoutMs: 400 },
        fetch: mockFetch({}).fetch,
      })

      try {
        r.beginRun()
        await r.confirmTransactions([PAYMENT])
        await r.confirmTransactions(["cd".repeat(32)])
        expect(links).toBe(1)
      } finally {
        r.close()
      }
    })
  })
})
