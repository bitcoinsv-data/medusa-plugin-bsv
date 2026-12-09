import { EventEmitter } from "node:events"

/** Protocol versions we speak: 1.4 up to 1.4.2 (the range ElectrumR serves). */
export const PROTOCOL_RANGE: [string, string] = ["1.4", "1.4.2"]

/** Requests allowed in one batch by the server. */
export const MAX_BATCH_REQUESTS = 500

/** Why a request failed. A `server` failure carries the server's own code. */
export type ElectrumFailure = "server" | "timeout" | "closed" | "connect"

/**
 * A failed request. For `server`, `code` is the error code of the answer:
 * 1 (refused), 2 (cannot answer now), -32000 (session allowance used up) or
 * one of the -326xx JSON-RPC codes.
 */
export class ElectrumError extends Error {
  constructor(
    message: string,
    readonly kind: ElectrumFailure,
    readonly code?: number
  ) {
    super(message)
  }
}

/** The part of the standard WebSocket this client uses (browsers, Node, `ws`). */
export interface WebSocketLike {
  readonly readyState: number
  onopen: ((event: unknown) => void) | null
  onmessage: ((event: { data: unknown }) => void) | null
  onclose: ((event: unknown) => void) | null
  onerror: ((event: unknown) => void) | null
  send(data: string): void
  close(code?: number): void
}

export type WebSocketConstructor = new (url: string) => WebSocketLike

export interface ElectrumClientOptions {
  url: string
  /** Sent to the server as the first half of `server.version`. */
  clientName: string
  /** Defaults to the WebSocket of Node. */
  WebSocket?: WebSocketConstructor
  /** An answer to a request must arrive within this time. */
  requestTimeoutMs?: number
  /** The WebSocket and `server.version` must be through within this time. */
  connectTimeoutMs?: number
  /** `server.ping` this often while the link is open. */
  pingIntervalMs?: number
  /** A ping unanswered for this long means the link is dead. */
  pingTimeoutMs?: number
  /**
   * Closes the link by itself after this long without a request of the
   * caller. 0 keeps it open. Pings do not count as use.
   */
  idleCloseMs?: number
  /** Opens the link again after it was lost, with backoff. */
  autoReconnect?: boolean
  backoffMinMs?: number
  backoffMaxMs?: number
  random?: () => number
  logger?: { warn(message: string): void; debug?(message: string): void }
}

interface Pending {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: ReturnType<typeof setTimeout>
}

const OPEN = 1

/** Hosts a plain `ws://` address may name: the machine itself, for tests. */
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"])

/**
 * Returns what is wrong with an ElectrumR address, or undefined when it can be
 * used. Only `wss://` is accepted, and `ws://` only on the loopback address.
 */
export function electrumUrlProblem(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return "must be a text"
  }

  let url: URL

  try {
    url = new URL(value)
  } catch {
    return "is not a web address"
  }

  if (url.protocol === "wss:") {
    return undefined
  }

  if (url.protocol === "ws:") {
    return LOOPBACK.has(url.hostname)
      ? undefined
      : "must start with wss://. ws:// is only accepted for localhost"
  }

  return "must start with wss://"
}

/** The wait before reconnect number `attempt` (0 is the first): doubling, capped, with jitter. */
export function backoffDelay(
  attempt: number,
  minMs: number,
  maxMs: number,
  random: () => number
): number {
  const base = Math.min(maxMs, minMs * 2 ** Math.min(attempt, 30))

  return Math.floor(base * (0.5 + random() * 0.5))
}

/**
 * Electrum protocol over one WebSocket, after the client class of the
 * ElectrumR guide: requests resolve by id, batches are one message, notices
 * go to listeners, and a ping every minute keeps the session open and finds a
 * link that died silently. Emits `reconnected` after a lost link was opened
 * again and `close` whenever a link ends. Every timer is `unref`ed.
 */
export class ElectrumClient extends EventEmitter {
  private ws?: WebSocketLike
  private opening?: Promise<void>
  private nextId = 1
  private readonly pending = new Map<number | string, Pending>()
  private readonly notices = new Map<string, Set<(...params: unknown[]) => void>>()
  private pingTimer?: ReturnType<typeof setInterval>
  private idleTimer?: ReturnType<typeof setTimeout>
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private attempts = 0
  private stopped = true
  private open_ = false
  private generation_ = 0
  private protocol_ = ""
  private server_ = ""

  private readonly requestTimeoutMs: number
  private readonly connectTimeoutMs: number
  private readonly pingIntervalMs: number
  private readonly pingTimeoutMs: number
  private readonly idleCloseMs: number
  private readonly backoffMinMs: number
  private readonly backoffMaxMs: number
  private readonly random: () => number

  constructor(private readonly options: ElectrumClientOptions) {
    super()

    const problem = electrumUrlProblem(options.url)

    if (problem) {
      throw new Error(`The ElectrumR address ${problem}`)
    }

    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000
    this.connectTimeoutMs = options.connectTimeoutMs ?? 10_000
    this.pingIntervalMs = options.pingIntervalMs ?? 60_000
    this.pingTimeoutMs = options.pingTimeoutMs ?? 10_000
    this.idleCloseMs = options.idleCloseMs ?? 0
    this.backoffMinMs = options.backoffMinMs ?? 1_000
    this.backoffMaxMs = options.backoffMaxMs ?? 60_000
    this.random = options.random ?? Math.random
  }

  get url(): string {
    return this.options.url
  }

  get connected(): boolean {
    return this.open_
  }

  /** Counts the links opened so far: a changed number means subscriptions are gone. */
  get generation(): number {
    return this.generation_
  }

  /** The protocol version the server chose, such as `1.4` or `1.4.2`. */
  get protocol(): string {
    return this.protocol_
  }

  get serverVersion(): string {
    return this.server_
  }

  /** `blockchain.scripthash.unsubscribe` exists from protocol 1.4.2 only. */
  get supportsUnsubscribe(): boolean {
    return this.protocol_ === "1.4.2"
  }

  /**
   * Opens the link and says hello with `server.version`. Does nothing when it
   * is open, and joins an attempt already under way. With `autoReconnect` the
   * client keeps the link up from here on.
   */
  async connect(): Promise<void> {
    if (this.open_) {
      return
    }

    if (this.reconnectTimer) {
      throw new ElectrumError("The link is down and will be opened again shortly", "closed")
    }

    this.stopped = false
    this.opening ??= this.openLink().finally(() => {
      this.opening = undefined
    })

    try {
      await this.opening
    } catch (error) {
      if (this.options.autoReconnect && !this.stopped) {
        this.scheduleReconnect()
      }

      throw error
    }
  }

  /** Listens to the notices of one method. Returns a function that stops listening. */
  onNotification(method: string, listener: (...params: unknown[]) => void): () => void {
    const set = this.notices.get(method) ?? new Set()

    set.add(listener)
    this.notices.set(method, set)

    return () => {
      set.delete(listener)
    }
  }

  /** One request. Resolves to the result, or rejects with an `ElectrumError`. */
  request(method: string, params: unknown[] = []): Promise<unknown> {
    this.touch()

    return this.ask(method, params, this.requestTimeoutMs)
  }

  /**
   * Several requests in one message. Resolves to one outcome per request, in
   * the order given; a request that failed is `rejected` with an
   * `ElectrumError` and does not affect the others.
   */
  batch(calls: [string, unknown[]?][]): Promise<PromiseSettledResult<unknown>[]> {
    if (calls.length > MAX_BATCH_REQUESTS) {
      throw new Error(`A batch holds at most ${MAX_BATCH_REQUESTS} requests`)
    }

    this.touch()

    if (!calls.length) {
      return Promise.resolve([])
    }

    const requests = calls.map(([method, params]) => ({
      jsonrpc: "2.0",
      id: this.nextId++,
      method,
      params: params ?? [],
    }))
    const answers = requests.map(
      ({ id }) => new Promise<unknown>((resolve, reject) => this.track(id, resolve, reject, this.requestTimeoutMs))
    )

    try {
      this.transmit(JSON.stringify(requests))
    } catch (error) {
      for (const { id } of requests) {
        this.fail(id, error as Error)
      }
    }

    return Promise.allSettled(answers)
  }

  /** Closes the link for good: no reconnect until `connect` is called again. */
  close(): void {
    this.stopped = true
    this.clearReconnect()
    this.teardown(new ElectrumError("The link was closed", "closed"))

    const ws = this.ws

    this.ws = undefined

    if (ws) {
      detach(ws)

      try {
        ws.close(1000)
      } catch {
        // already gone
      }
    }
  }

  private openLink(): Promise<void> {
    const Impl = this.options.WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket

    if (!Impl) {
      return Promise.reject(new ElectrumError("This Node.js has no WebSocket", "connect"))
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false
      let ws: WebSocketLike

      const finish = (error?: Error) => {
        if (settled) {
          return
        }

        settled = true
        clearTimeout(timer)

        if (error) {
          if (this.ws === ws) {
            this.ws = undefined
          }

          detach(ws)
          this.teardown(error)

          try {
            ws.close()
          } catch {
            // already gone
          }

          reject(error)
        } else {
          resolve()
        }
      }

      const timer = setTimeout(
        () => finish(new ElectrumError("The ElectrumR server did not answer in time", "connect")),
        this.connectTimeoutMs
      )

      timer.unref?.()

      try {
        ws = new Impl(this.options.url)
      } catch (error) {
        clearTimeout(timer)
        reject(new ElectrumError(`Cannot connect: ${(error as Error).message}`, "connect"))

        return
      }

      this.ws = ws
      ws.onerror = () => finish(new ElectrumError("Cannot connect to the ElectrumR server", "connect"))
      ws.onmessage = (event) => this.receive(event.data)
      ws.onclose = () => {
        if (!settled) {
          finish(new ElectrumError("The ElectrumR server closed the link", "connect"))
        } else if (this.ws === ws) {
          this.lost(ws)
        }
      }
      ws.onopen = () => {
        if (settled) {
          return
        }

        this.open_ = true
        this.ask("server.version", [this.options.clientName, PROTOCOL_RANGE], this.connectTimeoutMs).then(
          (answer) => {
            const [server, protocol] = Array.isArray(answer) ? answer : []

            if (typeof protocol !== "string") {
              this.open_ = false
              finish(new ElectrumError("The server's version answer was not understood", "connect"))

              return
            }

            this.server_ = String(server)
            this.protocol_ = protocol
            this.generation_ += 1
            this.attempts = 0
            this.startPing()
            this.touch()
            finish()
          },
          (error: Error) => {
            this.open_ = false
            finish(error)
          }
        )
      }
    })
  }

  private ask(method: string, params: unknown[], timeoutMs: number): Promise<unknown> {
    const id = this.nextId++

    return new Promise<unknown>((resolve, reject) => {
      this.track(id, resolve, reject, timeoutMs)

      try {
        this.transmit(JSON.stringify({ jsonrpc: "2.0", id, method, params }))
      } catch (error) {
        this.fail(id, error as Error)
      }
    })
  }

  private transmit(text: string): void {
    if (!this.ws || !this.open_ || this.ws.readyState !== OPEN) {
      throw new ElectrumError("The link to the ElectrumR server is closed", "closed")
    }

    this.ws.send(text)
  }

  private track(
    id: number | string,
    resolve: (value: unknown) => void,
    reject: (error: Error) => void,
    timeoutMs: number
  ): void {
    const timer = setTimeout(() => {
      this.pending.delete(id)
      reject(new ElectrumError("The ElectrumR server did not answer in time", "timeout"))
    }, timeoutMs)

    timer.unref?.()
    this.pending.set(id, { resolve, reject, timer })
  }

  private fail(id: number | string, error: Error): void {
    const waiting = this.pending.get(id)

    if (waiting) {
      clearTimeout(waiting.timer)
      this.pending.delete(id)
      waiting.reject(error)
    }
  }

  private receive(data: unknown): void {
    let message: unknown

    try {
      const text =
        typeof data === "string" ? data : Buffer.from(data as ArrayBuffer).toString("utf8")

      message = JSON.parse(text)
    } catch {
      return
    }

    this.dispatch(message)
  }

  private dispatch(message: unknown): void {
    if (Array.isArray(message)) {
      // The answer to a batch.
      for (const one of message) {
        this.dispatch(one)
      }

      return
    }

    const item = message as {
      id?: number | string | null
      result?: unknown
      error?: { code?: number; message?: string }
      method?: string
      params?: unknown
    }

    if (!item || typeof item !== "object") {
      return
    }

    if (item.id !== undefined && item.id !== null) {
      const waiting = this.pending.get(item.id)

      if (!waiting) {
        return
      }

      clearTimeout(waiting.timer)
      this.pending.delete(item.id)

      if (item.error) {
        waiting.reject(
          new ElectrumError(
            String(item.error.message ?? "The server refused the request"),
            "server",
            typeof item.error.code === "number" ? item.error.code : undefined
          )
        )
      } else {
        waiting.resolve(item.result)
      }

      return
    }

    if (typeof item.method === "string") {
      const params = Array.isArray(item.params) ? item.params : []

      for (const listener of this.notices.get(item.method) ?? []) {
        try {
          listener(...params)
        } catch (error) {
          this.options.logger?.debug?.(`A listener of ${item.method} failed: ${(error as Error).message}`)
        }
      }
    }
  }

  private startPing(): void {
    this.stopPing()
    this.pingTimer = setInterval(() => {
      const ws = this.ws

      this.ask("server.ping", [], this.pingTimeoutMs).catch((error: Error) => {
        // An error answer is still an answer. Silence is a dead link.
        if (error instanceof ElectrumError && error.kind !== "server" && this.ws === ws && ws) {
          this.options.logger?.debug?.("The ElectrumR link did not answer a ping and was closed.")
          this.lost(ws, true)
        }
      })
    }, this.pingIntervalMs)
    this.pingTimer.unref?.()
  }

  private stopPing(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer)
      this.pingTimer = undefined
    }
  }

  private touch(): void {
    if (!this.idleCloseMs || !this.open_) {
      return
    }

    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
    }

    this.idleTimer = setTimeout(() => this.close(), this.idleCloseMs)
    this.idleTimer.unref?.()
  }

  /** The link ended without us asking, or was found dead. */
  private lost(ws: WebSocketLike, abandon = false): void {
    if (this.ws !== ws) {
      return
    }

    this.ws = undefined

    if (abandon) {
      detach(ws)

      try {
        ws.close()
      } catch {
        // already gone
      }
    }

    this.teardown(new ElectrumError("The link to the ElectrumR server was lost", "closed"))
    this.emit("close")

    if (this.options.autoReconnect && !this.stopped) {
      this.scheduleReconnect()
    }
  }

  /** Stops the timers and rejects every request still waiting. */
  private teardown(error: Error): void {
    this.open_ = false
    this.stopPing()

    if (this.idleTimer) {
      clearTimeout(this.idleTimer)
      this.idleTimer = undefined
    }

    const waiting = [...this.pending.values()]

    this.pending.clear()

    for (const item of waiting) {
      clearTimeout(item.timer)
      item.reject(error)
    }
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) {
      return
    }

    const delay = backoffDelay(this.attempts, this.backoffMinMs, this.backoffMaxMs, this.random)

    this.attempts += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined

      if (this.stopped) {
        return
      }

      this.opening ??= this.openLink().finally(() => {
        this.opening = undefined
      })
      this.opening.then(
        () => this.emit("reconnected"),
        () => this.scheduleReconnect()
      )
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = undefined
    }
  }
}

function detach(ws: WebSocketLike): void {
  ws.onopen = null
  ws.onmessage = null
  ws.onclose = null
  ws.onerror = null
}
