import { WebSocket, WebSocketServer } from "ws"

type Json = Record<string, any>

export interface MockElectrum {
  url: string
  port: number
  /** Every request received, in order. */
  requests: { method: string; params: unknown[]; batch: boolean }[]
  /** Links opened so far. */
  connections: number
  history: Map<string, { tx_hash: string; height: number }[]>
  /** The status a script hash answers when followed (absent: null). */
  statuses: Map<string, string | null>
  /** Script hashes followed on a link that is open now. */
  readonly followed: Set<string>
  /** Transactions by txid: an object answers a verbose read, a string is the raw hex. */
  txs: Map<string, unknown>
  /** An error code for every request of a method. */
  fail: Map<string, { code: number; message: string }>
  state: {
    height: number
    /** Silently ignores `server.ping`. */
    ignorePings: boolean
    /** Does not answer anything but `server.version`. */
    mute: boolean
    /** Waits before answering the first request of this method. */
    delayFirst: Map<string, number>
    protocol: string
  }
  notify(method: string, params: unknown[]): void
  /** Closes every link from the server side. */
  dropLinks(): void
  close(): Promise<void>
}

/** A local stand-in for an ElectrumR server over WebSocket, on the loopback address. */
export async function startElectrum(port = 0): Promise<MockElectrum> {
  const sockets = new Set<WebSocket>()
  const wss = new WebSocketServer({ host: "127.0.0.1", port })

  await new Promise<void>((resolve) => wss.on("listening", () => resolve()))

  const address = wss.address() as { port: number }
  const mock: MockElectrum = {
    url: `ws://127.0.0.1:${address.port}`,
    port: address.port,
    requests: [],
    connections: 0,
    history: new Map(),
    statuses: new Map(),
    followed: new Set(),
    txs: new Map(),
    fail: new Map(),
    state: {
      height: 977_768,
      ignorePings: false,
      mute: false,
      delayFirst: new Map(),
      protocol: "1.4",
    },
    notify(method, params) {
      const text = JSON.stringify({ jsonrpc: "2.0", method, params })

      for (const socket of sockets) {
        socket.send(text)
      }
    },
    dropLinks() {
      for (const socket of sockets) {
        socket.terminate()
      }
    },
    close: async () => {
      for (const socket of sockets) {
        socket.terminate()
      }

      await new Promise<void>((resolve) => wss.close(() => resolve()))
    },
  }
  const delayed = new Set<string>()

  function answer(request: Json): Json | undefined {
    const { id, method, params = [] } = request
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id, result })
    const refuse = (code: number, message: string) => ({
      jsonrpc: "2.0",
      id,
      error: { code, message },
    })

    if (method === "server.version") {
      return reply(["ElectrumR 0.2.0", mock.state.protocol])
    }

    if (mock.state.mute) {
      return undefined
    }

    if (method === "server.ping") {
      return mock.state.ignorePings ? undefined : reply(null)
    }

    const failure = mock.fail.get(method)

    if (failure) {
      return refuse(failure.code, failure.message)
    }

    if (method === "blockchain.headers.subscribe") {
      return reply({ height: mock.state.height, hex: "00".repeat(80) })
    }

    if (method === "blockchain.scripthash.subscribe") {
      mock.followed.add(params[0])

      return reply(mock.statuses.get(params[0]) ?? null)
    }

    if (method === "blockchain.scripthash.unsubscribe") {
      return reply(mock.followed.delete(params[0]))
    }

    if (method === "blockchain.scripthash.get_history") {
      return reply(mock.history.get(params[0]) ?? [])
    }

    if (method === "blockchain.transaction.get") {
      const tx = mock.txs.get(params[0])

      return tx === undefined
        ? refuse(2, `daemon error: No such mempool or blockchain transaction: ${params[0]}`)
        : reply(tx)
    }

    return refuse(-32601, String(method))
  }

  wss.on("connection", (socket) => {
    sockets.add(socket)
    mock.connections += 1
    socket.on("close", () => {
      sockets.delete(socket)

      if (!sockets.size) {
        mock.followed.clear()
      }
    })
    socket.on("message", async (data) => {
      let message: Json | Json[]

      try {
        message = JSON.parse(data.toString())
      } catch {
        socket.send(JSON.stringify({ id: null, error: { code: -32700, message: "Parse error" } }))

        return
      }

      const batch = Array.isArray(message)
      const items = batch ? (message as Json[]) : [message as Json]

      for (const item of items) {
        mock.requests.push({ method: item.method, params: item.params ?? [], batch })
      }

      const pause = items
        .map((item) => (delayed.has(item.method) ? 0 : mock.state.delayFirst.get(item.method) ?? 0))
        .reduce((most, wait) => Math.max(most, wait), 0)

      for (const item of items) {
        if (mock.state.delayFirst.has(item.method)) {
          delayed.add(item.method)
        }
      }

      if (pause) {
        await new Promise((resolve) => setTimeout(resolve, pause))
      }

      const answers = items.map(answer).filter((item): item is Json => item !== undefined)

      if (socket.readyState !== WebSocket.OPEN || !answers.length) {
        return
      }

      socket.send(JSON.stringify(batch ? answers : answers[0]))
    })
  })

  return mock
}
