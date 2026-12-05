import { MemoryStore } from "../../../../../modules/bsv-payment/__tests__/memory-store"
import { ElectrumClient } from "../electrum-client"
import { ElectrumService } from "../electrum-service"
import { ServiceGuard } from "../guard"
import { ChainError, ClientHooks } from "../types"
import { scripthashForAddress } from "../../xpub"
import { clock } from "./helpers"
import { MockElectrum, startElectrum } from "./mock-electrum"

// The address, script and script hash of the ElectrumR guide ("Script hashes").
const ADDRESS = "12c6DSiU4Rq3P4ZxziKxzrL5LmMBrzjrJX"
const SCRIPT = "76a914119b098e2e980a229e139a9ed01a469e518e6f2688ac"
const HASH = "55f4cd3dabddd62707b374f69f66b97f5f53dac5b204bd6c09dcad39b54862d1"
const OTHER = "1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa"
const OTHER_SCRIPT = "76a91462e907b15cbf27d5425399ebf6f0fb50ebb88f1888ac"

// Transactions of the guide's `get_history_page` and `get_history_amounts` examples.
const MINED = "d6be34ccf6edddc3cf69842dce99fe503bf632ba2c2adb0f95c63f6706ae0c52"
const MEMPOOL = "cb2679bfd0a557b2dc0d8a6116822f3fcbe281ca3f3e18d3855aa7ea378fa373"
const PARENT = "dfdf0b375a987f17056e5e919ee6eadd87dad36c09c4016d4a03cea15e5c05e3"
const BLOCK_HASH = "00000000839a8e6886ab5951d76f411475428afc90947ee320161bbf18eb6048"

/** A verbose `blockchain.transaction.get` answer in the shape of the guide's example. */
function verbose(txid: string, outs: { n: number; coins: number; script: string }[], mined?: { height: number; confirmations: number }) {
  return {
    txid,
    hash: txid,
    version: 1,
    size: 134,
    locktime: 0,
    vin: [{ coinbase: "04ffff001d0104", sequence: 4294967295 }],
    vout: outs.map((out) => ({
      value: out.coins,
      n: out.n,
      scriptPubKey: { asm: "OP_DUP", hex: out.script, reqSigs: 1, type: "pubkeyhash", addresses: [ADDRESS] },
    })),
    ...(mined
      ? { blockhash: BLOCK_HASH, confirmations: mined.confirmations, time: 1, blocktime: 1, blockheight: mined.height }
      : {}),
    hex: "01",
  }
}

describe("ElectrumService", () => {
  let server: MockElectrum
  const services: ElectrumService[] = []
  const coolDown = jest.fn(async () => {})
  const gate = jest.fn(async () => {})
  const hooks: ClientHooks = { gate, observe: async () => {}, coolDown }

  const make = (options: { servers?: string[]; hooks?: ClientHooks } = {}) => {
    const service = new ElectrumService({
      servers: options.servers ?? [server.url],
      hooks: options.hooks ?? hooks,
      client: { requestTimeoutMs: 500, connectTimeoutMs: 500 },
    })

    services.push(service)

    return service
  }

  const methods = () => server.requests.map((request) => request.method)

  beforeEach(async () => {
    server = await startElectrum()
    gate.mockClear()
    coolDown.mockClear()
    server.history.set(HASH, [
      { tx_hash: MINED, height: 127_659 },
      { tx_hash: MEMPOOL, height: 0 },
      { tx_hash: PARENT, height: -1 },
    ])
    server.txs.set(MINED, verbose(MINED, [{ n: 0, coins: 0.02, script: SCRIPT }, { n: 1, coins: 1, script: OTHER_SCRIPT }], { height: 127_659, confirmations: 850_110 }))
    server.txs.set(MEMPOOL, verbose(MEMPOOL, [{ n: 0, coins: 0.00001337, script: SCRIPT }]))
    server.txs.set(PARENT, verbose(PARENT, [{ n: 3, coins: 0.5, script: SCRIPT }]))
  })

  afterEach(async () => {
    for (const service of services.splice(0)) {
      service.close()
    }

    await server.close()
  })

  it("names the address by the script hash of the guide", () => {
    expect(scripthashForAddress(ADDRESS)).toBe(HASH)
  })

  describe("readAddresses", () => {
    it("reads the history, then each transaction once, and keeps only the outputs of the address", async () => {
      const service = make()

      const [seen] = await service.readAddresses([{ address: ADDRESS, script: SCRIPT }])

      expect(seen.partial).toBeUndefined()
      expect(seen.outputs).toEqual([
        { txid: MINED, vout: 0, satoshis: 2_000_000, height: 127_659 },
        { txid: MEMPOOL, vout: 0, satoshis: 1337, height: null },
        { txid: PARENT, vout: 3, satoshis: 50_000_000, height: null },
      ])
      expect(methods()).toEqual([
        "server.version",
        "blockchain.scripthash.get_history",
        "blockchain.transaction.get",
        "blockchain.transaction.get",
        "blockchain.transaction.get",
      ])
      expect(server.requests[1].params).toEqual([HASH])
      expect(server.requests[2].params).toEqual([MINED, true])
    })

    it("reads a transaction it knows from its own memory the next time", async () => {
      const service = make()

      await service.readAddresses([{ address: ADDRESS, script: SCRIPT }])
      server.requests.length = 0
      await service.readAddresses([{ address: ADDRESS, script: SCRIPT }])

      expect(methods()).toEqual(["blockchain.scripthash.get_history"])
    })

    it("reads several addresses in one message and answers each", async () => {
      server.history.set(scripthashForAddress(OTHER), [])

      const service = make()
      const seen = await service.readAddresses([
        { address: ADDRESS, script: SCRIPT },
        { address: OTHER, script: OTHER_SCRIPT },
      ])

      expect(seen.map((item) => item.address)).toEqual([ADDRESS, OTHER])
      expect(seen[0].outputs).toHaveLength(3)
      expect(seen[1].outputs).toEqual([])
      expect(server.requests.filter((request) => request.method === "blockchain.scripthash.get_history")).toHaveLength(2)
      expect(server.requests[1].batch).toBe(true)
    })

    it("marks an address partial when a transaction cannot be decoded", async () => {
      // Hex only, as for a transaction over 1 MB.
      server.txs.set(PARENT, "0100000001")

      const service = make()
      const [seen] = await service.readAddresses([{ address: ADDRESS, script: SCRIPT }])

      expect(seen.partial).toBe(true)
      expect(seen.outputs.map((output) => output.txid)).toEqual([MINED, MEMPOOL])
    })

    it("marks an address partial when the server does not know a transaction", async () => {
      server.txs.delete(MEMPOOL)

      const service = make()
      const [seen] = await service.readAddresses([{ address: ADDRESS, script: SCRIPT }])

      expect(seen.partial).toBe(true)
    })

    it("marks an address partial when its history is refused, and still reads the others", async () => {
      server.fail.set("blockchain.scripthash.get_history", { code: 1, message: "history too large" })

      const service = make()
      const [seen] = await service.readAddresses([{ address: ADDRESS, script: SCRIPT }])

      expect(seen).toEqual({ address: ADDRESS, outputs: [], partial: true })
    })

    it("counts every request in the window", async () => {
      const service = make()

      await service.readAddresses([{ address: ADDRESS, script: SCRIPT }])

      // one history and three transactions
      expect(gate).toHaveBeenCalledTimes(4)
    })
  })

  describe("readTransactions", () => {
    it("reads each transaction fresh with its block and confirmations", async () => {
      const service = make()

      const facts = await service.readTransactions([MINED, MEMPOOL])

      expect(facts).toEqual([
        {
          txid: MINED,
          height: 127_659,
          blockHash: BLOCK_HASH,
          confirmations: 850_110,
          vouts: [
            { n: 0, satoshis: 2_000_000, script: SCRIPT },
            { n: 1, satoshis: 100_000_000, script: OTHER_SCRIPT },
          ],
        },
        { txid: MEMPOOL, height: null, vouts: [{ n: 0, satoshis: 1337, script: SCRIPT }] },
      ])
    })

    it("never answers from what it read before", async () => {
      const service = make()

      await service.readAddresses([{ address: ADDRESS, script: SCRIPT }])
      server.requests.length = 0
      // The server's view moved on: the transaction is in a block now.
      server.txs.set(MEMPOOL, verbose(MEMPOOL, [{ n: 0, coins: 0.00001337, script: SCRIPT }], { height: 127_700, confirmations: 2 }))

      const [fact] = await service.readTransactions([MEMPOOL])

      expect(methods()).toEqual(["blockchain.transaction.get"])
      expect(fact).toMatchObject({ txid: MEMPOOL, height: 127_700, confirmations: 2 })
    })

    it("leaves out a transaction it does not know or cannot decode", async () => {
      server.txs.set(PARENT, "0100000001")

      const service = make()
      const facts = await service.readTransactions([MINED, PARENT, "aa".repeat(32)])

      expect(facts.map((fact) => fact.txid)).toEqual([MINED])
    })

    it("does not take an answer for another transaction", async () => {
      server.txs.set(MEMPOOL, verbose(MINED, [{ n: 0, coins: 0.02, script: SCRIPT }]))

      const service = make()

      expect(await service.readTransactions([MEMPOOL])).toEqual([])
    })
  })

  describe("tip and used", () => {
    it("takes the tip from the header subscription and follows its notices", async () => {
      const service = make()

      expect(await service.tip()).toBe(977_768)

      server.notify("blockchain.headers.subscribe", [{ height: 977_769, hex: "ab" }])
      await new Promise((resolve) => setTimeout(resolve, 50))
      server.requests.length = 0

      expect(await service.tip()).toBe(977_769)
      expect(methods()).toEqual([])
    })

    it("subscribes again on a new link", async () => {
      const service = make()

      await service.tip()
      server.dropLinks()
      await new Promise((resolve) => setTimeout(resolve, 50))
      server.state.height = 977_800

      expect(await service.tip()).toBe(977_800)
      expect(server.connections).toBe(2)
    })
  })

  describe("rate limit", () => {
    it("cools down for a minute on -32000 and fails the read as a cooldown", async () => {
      server.fail.set("blockchain.scripthash.get_history", { code: -32000, message: "Rate limit exceeded" })

      const service = make()
      const error = await service.readAddresses([{ address: ADDRESS, script: SCRIPT }]).catch((caught) => caught)

      expect(error).toBeInstanceOf(ChainError)
      expect(error.kind).toBe("cooldown")
      expect(coolDown).toHaveBeenCalledWith(60)
    })

    it("holds the cooldown in the guard for every process", async () => {
      const store = new MemoryStore()
      const time = clock()
      const guard = new ServiceGuard("electrumr", undefined, { store, now: time.now, sleep: time.sleep })

      server.fail.set("blockchain.transaction.get", { code: -32000, message: "Rate limit exceeded" })

      const service = make({ hooks: guard.hooks() })

      await expect(service.readTransactions([MINED])).rejects.toMatchObject({ kind: "cooldown" })
      expect(await guard.cooldownUntil()).toBe(time.now() + 60_000)
      expect(await guard.hasRoom()).toBe(false)
      // Next call is refused before it reaches the server.
      server.requests.length = 0
      await expect(service.readTransactions([MINED])).rejects.toMatchObject({ kind: "cooldown" })
      expect(methods()).toEqual([])

      time.state.now += 61_000

      expect(await guard.hasRoom()).toBe(true)
    })

    it("allows 40 requests a minute", async () => {
      const store = new MemoryStore()
      const time = clock(Date.UTC(2026, 11, 3, 12, 0, 0, 0))
      const guard = new ServiceGuard("electrumr", undefined, { store, now: time.now, sleep: time.sleep })

      for (let count = 0; count < 40; count += 1) {
        await guard.gate()
      }

      await expect(guard.gate()).rejects.toMatchObject({ kind: "no_room" })
      expect(await guard.hasRoom()).toBe(false)

      time.state.now += 60_000

      await expect(guard.gate()).resolves.toBeUndefined()
    })

    it("stops a read the window has no room for", async () => {
      const store = new MemoryStore()
      const time = clock()
      const guard = new ServiceGuard("electrumr", { perMinute: 1 }, { store, now: time.now, sleep: time.sleep })
      const service = make({ hooks: guard.hooks() })

      await expect(service.readTransactions([MINED, MEMPOOL])).rejects.toMatchObject({ kind: "no_room" })
    })
  })

  describe("links", () => {
    it("fails as a network error when no server answers", async () => {
      const port = server.port

      await server.close()
      server = await startElectrum()

      const service = make({ servers: [`ws://127.0.0.1:${port}`] })

      await expect(service.tip()).rejects.toMatchObject({ kind: "network" })
    })

    it("goes on to the next server and stays with the one that worked", async () => {
      const port = server.port

      await server.close()
      server = await startElectrum()

      const down = `ws://127.0.0.1:${port}`
      const service = make({ servers: [down, server.url] })

      expect(await service.tip()).toBe(977_768)
      expect(service.endpoint).toBe(server.url)
    })

    it("opens one link for reads that start together", async () => {
      const service = make()

      await Promise.all([
        service.tip(),
        service.readAddresses([{ address: ADDRESS, script: SCRIPT }]),
        service.readTransactions([MINED]),
      ])

      expect(server.connections).toBe(1)
    })

    it("opens the link again after it was closed", async () => {
      const service = make()

      await service.tip()
      service.close()
      await service.tip()

      expect(server.connections).toBe(2)
    })

    it("opens no link of its own in a process without the live line", async () => {
      let line: ElectrumClient | undefined
      const service = new ElectrumService({
        servers: [server.url],
        hooks,
        client: { requestTimeoutMs: 500, connectTimeoutMs: 500 },
        shared: () => line,
      })

      services.push(service)

      // No line here: every read is refused and nothing is opened.
      await expect(service.tip()).rejects.toMatchObject({ kind: "unavailable" })
      await expect(service.readTransactions([MINED])).rejects.toMatchObject({ kind: "unavailable" })
      expect(server.connections).toBe(0)

      // A line that is not up yet is no link either.
      line = new ElectrumClient({ url: server.url, clientName: "test", requestTimeoutMs: 500 })
      await expect(service.readAddresses([{ address: ADDRESS, script: SCRIPT }])).rejects.toMatchObject({
        kind: "unavailable",
      })
      expect(server.connections).toBe(0)

      // Once the line is up, reads go over it and no second link is opened.
      await line.connect()

      try {
        expect(await service.tip()).toBe(977_768)
        expect(server.connections).toBe(1)
      } finally {
        line.close()
      }

      // The line went down again: refused, still no link of its own.
      await expect(service.tip()).rejects.toMatchObject({ kind: "unavailable" })
      expect(server.connections).toBe(1)
    })

    it("needs a server", () => {
      expect(() => new ElectrumService({ servers: [], hooks })).toThrow(/At least one/)
    })
  })
})
