import { ChainProviderName } from "../../types"
import { PLUGIN_VERSION } from "../version"
import { scripthashForAddress } from "../xpub"
import {
  ElectrumClient,
  ElectrumClientOptions,
  ElectrumError,
} from "./electrum-client"
import {
  AddressObservation,
  ChainError,
  ChainService,
  ClientHooks,
  ObservedOutput,
  TxFact,
  Vout,
  WatchedAddress,
} from "./types"
import { parseVouts } from "./woc-client"

/** Requests sent in one message. */
const BATCH = 20
/** How long a link stays open without a read of ours. */
const IDLE_CLOSE_MS = 120_000
/** How long a server answering -32000 is left alone. */
export const RATE_LIMIT_COOLDOWN_SECONDS = 60
/** Said when this process has no live line up to read ElectrumR over. */
export const LINE_NOT_HERE =
  "ElectrumR is read only by the process that holds the live line while its link is up; this check uses the other data services"

export interface ElectrumServiceOptions {
  /** `wss://` addresses of ElectrumR servers, tried in order. */
  servers: string[]
  hooks: ClientHooks
  /** Replaces parts of the link settings, for tests. */
  client?: Partial<ElectrumClientOptions>
  /**
   * The live line's own link, when this process holds it. Reads go over it
   * while it is up, so one process keeps one link to the server.
   */
  shared?: () => ElectrumClient | undefined
}

interface HistoryItem {
  tx_hash?: unknown
  height?: unknown
}

/**
 * Reads the chain from an ElectrumR server over a secure WebSocket. It is
 * never in the sweep order: the capture check reads it as one of the two
 * operators, and the live path reads it first.
 */
export class ElectrumService implements ChainService {
  readonly name: ChainProviderName = "electrumr"
  readonly maxBatch = BATCH

  private client?: ElectrumClient
  private linking?: Promise<ElectrumClient>
  private index = 0
  /** Outputs of transactions read before. A transaction never changes. */
  private readonly vouts = new Map<string, Vout[]>()
  private tipClient?: ElectrumClient
  private tipHeight?: number

  constructor(private readonly options: ElectrumServiceOptions) {
    if (!options.servers.length) {
      throw new Error("At least one ElectrumR server is needed")
    }
  }

  /** The server in use, or the first one before any link. */
  get endpoint(): string {
    return this.options.servers[this.index]
  }

  /** Closes the link. A later read opens it again. */
  close(): void {
    this.client?.close()
    this.client = undefined
  }

  /** Reads the history of every address, then the transactions it names. */
  async readAddresses(batch: WatchedAddress[]): Promise<AddressObservation[]> {
    const client = await this.link()
    const histories = await this.run(
      client,
      batch.map((item) => ["blockchain.scripthash.get_history", [scripthashForAddress(item.address)]])
    )
    const heights = new Map<string, Map<string, number | null>>()
    const partial = new Set<string>()
    const needed = new Set<string>()

    batch.forEach((item, position) => {
      const outcome = histories[position]
      const found = new Map<string, number | null>()

      heights.set(item.address, found)

      if (outcome.status !== "fulfilled" || !Array.isArray(outcome.value)) {
        // A refused or unreadable history proves nothing: the next service is asked too.
        partial.add(item.address)

        return
      }

      for (const entry of outcome.value as HistoryItem[]) {
        if (typeof entry?.tx_hash !== "string" || !Number.isInteger(entry.height)) {
          partial.add(item.address)
          continue
        }

        // Height 0 and -1 are the mempool (-1: an input is unconfirmed too).
        found.set(entry.tx_hash, (entry.height as number) > 0 ? (entry.height as number) : null)

        if (!this.vouts.has(entry.tx_hash)) {
          needed.add(entry.tx_hash)
        }
      }
    })

    const undecoded = await this.loadTransactions(client, [...needed])

    return batch.map((item) => {
      const outputs: ObservedOutput[] = []
      let incomplete = partial.has(item.address)

      for (const [txid, height] of heights.get(item.address) ?? []) {
        if (undecoded.has(txid)) {
          // Over 1 MB, or not readable now: another service reads it.
          incomplete = true
          continue
        }

        for (const vout of this.vouts.get(txid) ?? []) {
          if (vout.script === item.script) {
            outputs.push({ txid, vout: vout.n, satoshis: vout.satoshis, height })
          }
        }
      }

      return { address: item.address, outputs, ...(incomplete ? { partial: true } : {}) }
    })
  }

  /** The height of the last block header, followed from the server's notices. */
  async tip(): Promise<number> {
    const client = await this.link()

    if (this.tipClient !== client || this.tipHeight === undefined) {
      const [outcome] = await this.run(client, [["blockchain.headers.subscribe", []]])

      if (outcome.status !== "fulfilled") {
        throw toChainError(outcome.reason)
      }

      const height = (outcome.value as { height?: unknown } | undefined)?.height

      if (!Number.isInteger(height) || (height as number) <= 0) {
        throw new ChainError("The chain tip answer was not understood", "parse")
      }

      this.tipClient = client
      this.tipHeight = height as number
      client.onNotification("blockchain.headers.subscribe", (header) => {
        const next = (header as { height?: unknown } | undefined)?.height

        if (this.tipClient === client && Number.isInteger(next) && (next as number) > 0) {
          this.tipHeight = next as number
        }
      })
    }

    return this.tipHeight
  }

  /**
   * Reads transactions fresh for the capture check, one verbose
   * `blockchain.transaction.get` each, never from what was read before. A
   * transaction the server does not know or cannot decode is left out.
   */
  async readTransactions(txids: string[], notFound?: Set<string>): Promise<TxFact[]> {
    const client = await this.link()
    const facts: TxFact[] = []

    await this.options.hooks.room?.(txids.length)

    for (let start = 0; start < txids.length; start += BATCH) {
      const chunk = txids.slice(start, start + BATCH)
      const outcomes = await this.run(
        client,
        chunk.map((txid) => ["blockchain.transaction.get", [txid, true]])
      )

      outcomes.forEach((outcome, position) => {
        if (outcome.status === "rejected") {
          const error = outcome.reason as ElectrumError

          if (error.kind === "server" && /No such (mempool or blockchain )?transaction/i.test(error.message)) {
            notFound?.add(chunk[position])
          }
        }

        const fact =
          outcome.status === "fulfilled" ? factFrom(chunk[position], outcome.value) : undefined

        if (fact) {
          facts.push(fact)
        }
      })
    }

    return facts
  }

  /** Reads and remembers the outputs of transactions. Returns those that could not be decoded. */
  private async loadTransactions(client: ElectrumClient, txids: string[]): Promise<Set<string>> {
    const undecoded = new Set<string>()

    await this.options.hooks.room?.(txids.length)

    for (let start = 0; start < txids.length; start += BATCH) {
      const chunk = txids.slice(start, start + BATCH)
      const outcomes = await this.run(
        client,
        chunk.map((txid) => ["blockchain.transaction.get", [txid, true]])
      )

      outcomes.forEach((outcome, position) => {
        const txid = chunk[position]
        const record = outcome.status === "fulfilled" ? decoded(outcome.value) : undefined

        if (!record || record.txid !== txid) {
          undecoded.add(txid)

          return
        }

        if (this.vouts.size > 20_000) {
          this.vouts.clear()
        }

        try {
          this.vouts.set(txid, parseVouts(record.vout))
        } catch {
          // An answer that cannot be read counts as no answer.
          undecoded.add(txid)
        }
      })
    }

    return undecoded
  }

  /**
   * Sends requests as one message, each taking one place in the service's
   * window. A server error for one request is its own outcome. The session
   * allowance running out, or a link that fails, fails the whole read.
   */
  private async run(
    client: ElectrumClient,
    calls: [string, unknown[]][]
  ): Promise<PromiseSettledResult<unknown>[]> {
    await this.options.hooks.room?.(calls.length)

    for (let count = 0; count < calls.length; count += 1) {
      await this.options.hooks.gate()
    }

    const outcomes = await client.batch(calls)

    for (const outcome of outcomes) {
      if (outcome.status === "rejected") {
        const error = outcome.reason as ElectrumError

        if (error.kind === "server" && error.code === -32000) {
          await this.options.hooks.coolDown?.(RATE_LIMIT_COOLDOWN_SECONDS)

          throw new ChainError("ElectrumR refused the request: rate limit exceeded", "cooldown")
        }

        if (error.kind !== "server") {
          throw toChainError(error)
        }
      }
    }

    return outcomes
  }

  private link(): Promise<ElectrumClient> {
    const shared = this.options.shared?.()

    if (shared?.connected) {
      return Promise.resolve(shared)
    }

    if (this.client?.connected) {
      return Promise.resolve(this.client)
    }

    // One link per deployment: only the process that holds the live line
    // reads ElectrumR, and only while that link is up.
    if (this.options.shared) {
      return Promise.reject(new ChainError(LINE_NOT_HERE, "unavailable"))
    }

    this.linking ??= this.connect().finally(() => {
      this.linking = undefined
    })

    return this.linking
  }

  /** Opens a link to the first server that answers, starting with the last good one. */
  private async connect(): Promise<ElectrumClient> {
    const { servers } = this.options
    let failure: unknown

    this.client?.close()
    this.client = undefined

    for (let tried = 0; tried < servers.length; tried += 1) {
      const index = (this.index + tried) % servers.length
      const client = new ElectrumClient({
        clientName: `medusa-plugin-bsv ${PLUGIN_VERSION}`,
        idleCloseMs: IDLE_CLOSE_MS,
        ...this.options.client,
        url: servers[index],
      })

      try {
        await client.connect()
        this.index = index
        this.client = client

        return client
      } catch (error) {
        failure = error
        client.close()
      }
    }

    if (failure instanceof ElectrumError && failure.kind === "server" && failure.code === -32000) {
      await this.options.hooks.coolDown?.(RATE_LIMIT_COOLDOWN_SECONDS)

      throw new ChainError("ElectrumR refused the request: rate limit exceeded", "cooldown")
    }

    if (failure instanceof ChainError) {
      throw failure
    }

    throw new ChainError(`The data service did not answer: ${(failure as Error)?.message}`, "network")
  }
}

interface Decoded {
  txid: string
  vout: unknown[]
  blockheight?: unknown
  blockhash?: unknown
  confirmations?: unknown
}

/** A verbose transaction answer, or undefined for hex only, an unknown shape, or an error. */
function decoded(value: unknown): Decoded | undefined {
  const record = value as Decoded | undefined

  return record && typeof record === "object" && typeof record.txid === "string" && Array.isArray(record.vout)
    ? record
    : undefined
}

function factFrom(txid: string, value: unknown): TxFact | undefined {
  const record = decoded(value)

  if (!record || record.txid !== txid) {
    return undefined
  }

  let vouts: Vout[]

  try {
    vouts = parseVouts(record.vout)
  } catch {
    // An answer that cannot be read counts as no answer.
    return undefined
  }

  const mined = Number.isInteger(record.blockheight) && (record.blockheight as number) > 0

  return {
    txid,
    height: mined ? (record.blockheight as number) : null,
    ...(typeof record.blockhash === "string" && record.blockhash
      ? { blockHash: record.blockhash.toLowerCase() }
      : {}),
    ...(Number.isInteger(record.confirmations)
      ? { confirmations: record.confirmations as number }
      : {}),
    vouts,
  }
}

/** The reader's kind of failure for what went wrong on the link. */
function toChainError(error: unknown): ChainError {
  if (error instanceof ChainError) {
    return error
  }

  if (error instanceof ElectrumError) {
    if (error.kind === "server") {
      return new ChainError(
        `ElectrumR answered error ${error.code}: ${error.message}`,
        "parse",
        undefined,
        undefined,
        { code: error.code }
      )
    }

    return new ChainError(`The data service did not answer: ${error.message}`, "network")
  }

  return new ChainError(`The data service did not answer: ${(error as Error)?.message}`, "network")
}
