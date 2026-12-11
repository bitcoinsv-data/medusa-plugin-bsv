import {
  backoffDelay,
  ElectrumClient,
  ElectrumClientOptions,
  ElectrumError,
  electrumUrlProblem,
} from "../electrum-client"
import { MockElectrum, startElectrum } from "./mock-electrum"

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms

  while (!check()) {
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for the condition")
    }

    await wait(10)
  }
}

describe("ElectrumClient", () => {
  let server: MockElectrum
  const clients: ElectrumClient[] = []

  const make = (options: Partial<ElectrumClientOptions> = {}) => {
    const client = new ElectrumClient({ url: server.url, clientName: "test 1.0", ...options })

    clients.push(client)

    return client
  }

  beforeEach(async () => {
    server = await startElectrum()
  })

  afterEach(async () => {
    for (const client of clients.splice(0)) {
      client.close()
    }

    await server.close()
  })

  it("says hello first with the version range and keeps what the server chose", async () => {
    const client = make()

    await client.connect()

    expect(server.requests[0]).toEqual({
      method: "server.version",
      params: ["test 1.0", ["1.4", "1.4.2"]],
      batch: false,
    })
    expect(client.protocol).toBe("1.4")
    expect(client.supportsUnsubscribe).toBe(false)
    expect(client.serverVersion).toBe("ElectrumR 0.2.0")
    expect(client.generation).toBe(1)
  })

  it("knows when unsubscribe exists", async () => {
    server.state.protocol = "1.4.2"

    const client = make()

    await client.connect()

    expect(client.supportsUnsubscribe).toBe(true)
  })

  it("matches answers that arrive out of order by their id", async () => {
    server.state.delayFirst.set("blockchain.block.header", 120)

    const client = make()

    await client.connect()
    server.history.set("aa", [{ tx_hash: "t", height: 1 }])

    const slow = client.request("blockchain.block.header", [1])
    const fast = client.request("blockchain.scripthash.get_history", ["aa"])

    // The first one is still unanswered when the second one comes back.
    await expect(fast).resolves.toEqual([{ tx_hash: "t", height: 1 }])
    await expect(slow).rejects.toMatchObject({ kind: "server", code: -32601 })
  })

  it("sends a batch as one message and hands back one outcome per request", async () => {
    server.history.set("aa", [{ tx_hash: "t1", height: 5 }])

    const client = make()

    await client.connect()

    const outcomes = await client.batch([
      ["blockchain.scripthash.get_history", ["aa"]],
      ["blockchain.nosuch.method", []],
      ["blockchain.scripthash.get_history", ["bb"]],
    ])

    expect(server.requests.slice(1).map((request) => request.batch)).toEqual([true, true, true])
    expect(outcomes[0]).toEqual({ status: "fulfilled", value: [{ tx_hash: "t1", height: 5 }] })
    expect(outcomes[1]).toMatchObject({ status: "rejected", reason: { kind: "server", code: -32601 } })
    expect(outcomes[2]).toEqual({ status: "fulfilled", value: [] })
  })

  it("refuses a batch over the 500 requests the server takes", async () => {
    const client = make()

    await client.connect()

    expect(() => client.batch(Array.from({ length: 501 }, () => ["server.ping", []]))).toThrow(/at most 500/)
  })

  it("routes a notice to the listeners of its method only", async () => {
    const client = make()
    const heads: unknown[] = []
    const scripts: unknown[][] = []

    client.onNotification("blockchain.headers.subscribe", (header) => heads.push(header))
    const stop = client.onNotification("blockchain.scripthash.subscribe", (...params) => scripts.push(params))

    await client.connect()
    server.notify("blockchain.headers.subscribe", [{ height: 977_769, hex: "ab" }])
    server.notify("blockchain.scripthash.subscribe", ["hash", "status"])
    await until(() => heads.length === 1 && scripts.length === 1)

    expect(heads).toEqual([{ height: 977_769, hex: "ab" }])
    expect(scripts).toEqual([["hash", "status"]])

    stop()
    server.notify("blockchain.scripthash.subscribe", ["hash", "again"])
    await wait(50)

    expect(scripts).toHaveLength(1)
  })

  it.each([
    [1, "height should be a non-negative integer"],
    [2, "daemon error: busy"],
    [-32000, "Rate limit exceeded"],
    [-32602, "scripthash must be 64 hex characters"],
  ])("keeps the server's error code %i", async (code, message) => {
    server.fail.set("blockchain.block.header", { code, message })

    const client = make()

    await client.connect()

    const error = await client.request("blockchain.block.header", [1]).catch((caught) => caught)

    expect(error).toBeInstanceOf(ElectrumError)
    expect(error).toMatchObject({ kind: "server", code, message })
    // An error answers one request, the link stays up.
    expect(client.connected).toBe(true)
  })

  it("gives up on a request nobody answers", async () => {
    const client = make({ requestTimeoutMs: 80 })

    await client.connect()
    server.state.mute = true

    await expect(client.request("blockchain.block.header", [1])).rejects.toMatchObject({ kind: "timeout" })
  })

  it("rejects what is waiting when the link closes", async () => {
    const client = make()
    const closed = jest.fn()

    client.on("close", closed)
    await client.connect()
    server.state.mute = true

    const waiting = client.request("blockchain.block.header", [1])

    await wait(30)
    server.dropLinks()

    await expect(waiting).rejects.toMatchObject({ kind: "closed" })
    expect(client.connected).toBe(false)
    expect(closed).toHaveBeenCalledTimes(1)
    await expect(client.request("server.ping")).rejects.toMatchObject({ kind: "closed" })
  })

  it("pings on its interval and keeps the link while the answers come", async () => {
    const client = make({ pingIntervalMs: 40, pingTimeoutMs: 200 })

    await client.connect()
    await until(() => server.requests.filter((request) => request.method === "server.ping").length >= 3)

    expect(client.connected).toBe(true)
  })

  it("treats a ping that stays unanswered as a dead link", async () => {
    const client = make({ pingIntervalMs: 40, pingTimeoutMs: 60 })
    const closed = jest.fn()

    client.on("close", closed)
    await client.connect()
    server.state.ignorePings = true

    const started = Date.now()

    await until(() => !client.connected)

    // One interval, then the dead-link time: well inside the next ping.
    expect(Date.now() - started).toBeLessThan(400)
    expect(closed).toHaveBeenCalledTimes(1)
  })

  it("does not reconnect on its own unless asked", async () => {
    const client = make()

    await client.connect()
    server.dropLinks()
    await until(() => !client.connected)
    await wait(150)

    expect(server.connections).toBe(1)
  })

  it("reconnects with backoff, says hello again and reports it", async () => {
    const client = make({ autoReconnect: true, backoffMinMs: 20, backoffMaxMs: 80, random: () => 1 })
    const reconnected = jest.fn()

    client.on("reconnected", reconnected)
    await client.connect()
    server.dropLinks()
    await until(() => reconnected.mock.calls.length === 1)

    expect(client.connected).toBe(true)
    expect(client.generation).toBe(2)
    expect(server.connections).toBe(2)
    expect(server.requests.filter((request) => request.method === "server.version")).toHaveLength(2)
  })

  it("keeps trying while the server is away, with growing waits", async () => {
    const client = make({ autoReconnect: true, backoffMinMs: 30, backoffMaxMs: 400, random: () => 1 })

    await client.connect()

    const port = server.port

    await server.close()
    await until(() => !client.connected)
    await wait(350)

    // Back again on the same port.
    server = await startElectrum(port)

    const reconnected = new Promise<void>((resolve) => client.once("reconnected", () => resolve()))

    await reconnected
    expect(client.connected).toBe(true)
  })

  it("fails to connect to nothing", async () => {
    const port = server.port

    await server.close()
    server = await startElectrum()

    const client = make({ url: `ws://127.0.0.1:${port}`, connectTimeoutMs: 500 })

    await expect(client.connect()).rejects.toMatchObject({ kind: "connect" })
  })

  it("closes a link nobody used for the idle time", async () => {
    const client = make({ idleCloseMs: 60, pingIntervalMs: 20 })

    await client.connect()
    await until(() => !client.connected)

    // Pings were going out and did not count as use.
    expect(server.requests.some((request) => request.method === "server.ping")).toBe(true)
  })

  it("does not reconnect after close() is called", async () => {
    const client = make({ autoReconnect: true, backoffMinMs: 10, backoffMaxMs: 20 })

    await client.connect()
    client.close()
    await wait(100)

    expect(server.connections).toBe(1)
    expect(client.connected).toBe(false)
  })
})

describe("backoffDelay", () => {
  it("doubles from the minimum up to the maximum", () => {
    const at = (attempt: number) => backoffDelay(attempt, 1000, 60_000, () => 1)

    expect([0, 1, 2, 3, 4, 5, 6, 7, 8].map(at)).toEqual([
      1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000, 60_000,
    ])
  })

  it("takes between half and all of the wait, so clients do not move together", () => {
    expect(backoffDelay(3, 1000, 60_000, () => 0)).toBe(4000)
    expect(backoffDelay(3, 1000, 60_000, () => 0.5)).toBe(6000)
    expect(backoffDelay(3, 1000, 60_000, () => 0.999)).toBeLessThan(8000)
  })
})

describe("electrumUrlProblem", () => {
  it("takes wss and refuses plain ws except on this machine", () => {
    expect(electrumUrlProblem("wss://sv2.satoshi.io:50004")).toBeUndefined()
    expect(electrumUrlProblem("ws://127.0.0.1:1234")).toBeUndefined()
    expect(electrumUrlProblem("ws://localhost:1234")).toBeUndefined()
    expect(electrumUrlProblem("ws://[::1]:1234")).toBeUndefined()
    expect(electrumUrlProblem("ws://sv2.satoshi.io:50004")).toMatch(/wss:\/\//)
    expect(electrumUrlProblem("https://sv2.satoshi.io")).toMatch(/wss:\/\//)
    expect(electrumUrlProblem("tcp://sv2.satoshi.io:50001")).toMatch(/wss:\/\//)
    expect(electrumUrlProblem("not a url")).toMatch(/web address/)
    expect(electrumUrlProblem(42)).toBe("must be a string")
  })

  it("is enforced by the client itself", () => {
    expect(() => new ElectrumClient({ url: "ws://example.com", clientName: "x" })).toThrow(/wss/)
  })
})
