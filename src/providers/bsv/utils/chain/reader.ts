import { BsvStore } from "../../../../modules/bsv-payment/store"
import type { BsvNetwork } from "../xpub"
import {
  ChainProviderConfig,
  ChainProviderName,
  RestChainProviderName,
} from "../../types"
import { BitailsClient } from "./bitails-client"
import { ElectrumClient } from "./electrum-client"
import { ElectrumService, ElectrumServiceOptions } from "./electrum-service"
import { GuardDeps, ServiceGuard } from "./guard"
import {
  AddressObservation,
  ChainError,
  ChainService,
  ObservedOutput,
  TxFact,
  Vout,
  WatchedAddress,
} from "./types"
import { WocClient } from "./woc-client"

export const DEFAULT_BASE_URLS: Record<RestChainProviderName, string> = {
  whatsonchain: "https://api.whatsonchain.com/v1/bsv/main",
  bananablocks: "https://bananablocks.com/api/v1",
  bitails: "https://api.bitails.io",
}

/** The services' endpoints for the BSV test network. */
export const TEST_BASE_URLS: Record<RestChainProviderName, string> = {
  whatsonchain: "https://api.whatsonchain.com/v1/bsv/test",
  bananablocks: "https://test.bananablocks.com/api/v1",
  bitails: "https://test-api.bitails.io",
}

export const DEFAULT_CHAIN_PROVIDERS: RestChainProviderName[] = [
  "whatsonchain",
  "bananablocks",
  "bitails",
]

const TIMEOUT_MS = 10_000
/** A service that is not read in this process is mentioned at most this often. */
const NOTICE_MS = 60 * 60 * 1000
/** A retry-after longer than this sends the batch to the next service instead. */
const MAX_WAIT_SECONDS = 10

interface Logger {
  warn(message: string): void
  info?(message: string): void
  debug?(message: string): void
}

export interface ReaderOptions {
  providers?: (RestChainProviderName | ChainProviderConfig)[]
  /** The network the key belongs to; the services' test endpoints are read on `test`. */
  network?: BsvNetwork
  /**
   * The ElectrumR live line. Off unless given: an address it announced is read
   * there first. Capture never reads it, and it is never part of the sweep
   * order.
   */
  electrum?: false | { servers: string[] }
  /** Replaces parts of the ElectrumR link, for tests. */
  electrumLink?: ElectrumServiceOptions["client"]
  /** The live line's link while this process holds it: ElectrumR reads go over it. */
  electrumShared?: () => ElectrumClient | undefined
  store: BsvStore
  fetch?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  logger?: Logger
}

interface Entry {
  service: ChainService
  guard: ServiceGuard
  /** Services that answered 429 or did not answer this run are skipped for the rest of it. */
  skipped: boolean
  keyWarned: boolean
  /** When this process last said the service is not read here. */
  noticedAt?: number
  /** Where the service is really read: two entries with one endpoint are one operator. */
  readonly endpoint: string
}

export interface ObservationResult {
  outputs: ObservedOutput[]
  reportedBy: ChainProviderName[]
}

/** One data service's own answer about one transaction. */
export interface OperatorFact {
  operator: ChainProviderName
  fact: TxFact
}

/**
 * Each operator's own answers, by transaction. `silent` counts, per
 * transaction, the operators that answered the read but did not list it.
 */
export type Confirmations = Map<string, OperatorFact[]> & {
  silent?: Map<string, number>
  /**
   * Per transaction, how many different services said in so many words that
   * they do not know it. A busy, partial or unreadable answer is not counted,
   * and two entries on one endpoint are one service.
   */
  notFound?: Map<string, number>
}

/** What one data service's transaction history says about an address. */
export interface HistoryAnswer {
  /** True when the service lists at least one transaction for the address. */
  used: boolean
  operator: ChainProviderName
}

/** Addresses, in order, up to the first one known to have no history, that no service answered for yet. */
function stillNeeded(addresses: string[], result: Map<string, HistoryAnswer>): string[] {
  const needed: string[] = []

  for (const address of addresses) {
    const known = result.get(address)

    if (known?.used === false) {
      break
    }

    if (!known) {
      needed.push(address)
    }
  }

  return needed
}

/** Operators that must answer, and agree, before money is captured. */
export const GATE_OPERATORS = 2

export function normalizeProviders(
  list: (RestChainProviderName | ChainProviderConfig)[] | undefined
): ChainProviderConfig[] {
  return (list ?? DEFAULT_CHAIN_PROVIDERS).map((item) =>
    typeof item === "string" ? { name: item } : item
  )
}

/**
 * Reads the chain through several data services in order, with automatic
 * fallback, inside each service's documented limits. Observations only add:
 * an output is never removed because one service does not list it.
 */
export class ChainReader {
  private readonly entries: Entry[]
  /** ElectrumR: reads the addresses it announced, kept out of the sweep order. */
  private readonly electrum?: Entry
  private readonly store: BsvStore
  private readonly now: () => number
  private readonly sleep: (ms: number) => Promise<void>
  private readonly logger?: Logger

  constructor(options: ReaderOptions) {
    const fetchImpl = options.fetch ?? fetch

    this.store = options.store
    this.now = options.now ?? Date.now
    this.sleep = options.sleep ?? ((ms) => new Promise((done) => setTimeout(done, ms)))
    this.logger = options.logger

    const deps: GuardDeps = { store: options.store, now: this.now, sleep: this.sleep }
    const txCache = new Map<string, Vout[]>()
    const network = options.network ?? "main"
    const defaults = network === "test" ? TEST_BASE_URLS : DEFAULT_BASE_URLS

    this.entries = normalizeProviders(options.providers).map((config) => {
      const guard = new ServiceGuard(config.name, config.limits, deps)
      const clientOptions = {
        baseUrl: (config.baseUrl ?? defaults[config.name]).replace(/\/+$/, ""),
        apiKey: config.apiKey,
        fetch: fetchImpl,
        hooks: guard.hooks(),
        timeoutMs: TIMEOUT_MS,
      }
      const service =
        config.name === "bitails"
          ? new BitailsClient(clientOptions)
          : new WocClient(config.name, clientOptions, txCache, network)

      const endpoint =
        config.name === "bananablocks"
          ? `${clientOptions.baseUrl}/bsv/${network}`
          : clientOptions.baseUrl

      return { service, guard, skipped: false, keyWarned: false, endpoint }
    })

    if (options.electrum) {
      const guard = new ServiceGuard("electrumr", undefined, deps)
      const service = new ElectrumService({
        servers: options.electrum.servers,
        hooks: guard.hooks(),
        client: options.electrumLink,
        shared: options.electrumShared,
      })

      this.electrum = {
        service,
        guard,
        skipped: false,
        keyWarned: false,
        get endpoint() {
          return service.endpoint
        },
      }
    }
  }

  /** Closes the ElectrumR link, if one is open. */
  close(): void {
    ;(this.electrum?.service as ElectrumService | undefined)?.close()
  }

  /** Forgets the services skipped for the previous run. */
  beginRun(): void {
    for (const entry of this.electrum ? [this.electrum, ...this.entries] : this.entries) {
      entry.skipped = false
    }
  }

  /** Names of the services, in the order they are tried. */
  get order(): ChainProviderName[] {
    return this.entries.map((entry) => entry.service.name)
  }

  /**
   * Reads what the services know about the addresses. An address no service
   * could read is missing from the result and stays due. With `electrumFirst`
   * the live line's server is asked first, then the services in order.
   */
  async readAddresses(
    watched: WatchedAddress[],
    options: { electrumFirst?: boolean } = {}
  ): Promise<Map<string, ObservationResult>> {
    const result = new Map<string, ObservationResult>()
    let pending = [...watched]
    // Addresses a service answered only in part are asked of the next one too.
    const partial = new Set<string>()
    // A payment that was just announced by ElectrumR is read there first: it
    // is the server that saw it. The sweep never asks it.
    const order =
      options.electrumFirst && this.electrum ? [this.electrum, ...this.entries] : this.entries

    for (const entry of order) {
      if (!pending.length) {
        break
      }

      if (entry.skipped || !(await entry.guard.hasRoom())) {
        continue
      }

      const unread: WatchedAddress[] = []

      for (let start = 0; start < pending.length; start += entry.service.maxBatch) {
        const batch = pending.slice(start, start + entry.service.maxBatch)

        // A service that failed on an earlier batch is not asked again.
        if (entry.skipped) {
          unread.push(...batch)
          continue
        }

        const observed = await this.attempt(entry, () => entry.service.readAddresses(batch))

        if (!observed) {
          unread.push(...batch)
          continue
        }

        for (const item of observed) {
          this.merge(result, item, entry.service.name)

          if (item.partial) {
            partial.add(item.address)
            unread.push(batch.find((candidate) => candidate.address === item.address)!)
          }
        }
      }

      pending = unread.filter(
        (item, index, all) => all.findIndex((other) => other.address === item.address) === index
      )
    }

    return result
  }

  private merge(
    result: Map<string, ObservationResult>,
    item: AddressObservation,
    name: ChainProviderName
  ): void {
    const current = result.get(item.address) ?? { outputs: [], reportedBy: [] }
    const known = new Map(current.outputs.map((output) => [`${output.txid}:${output.vout}`, output]))

    for (const output of item.outputs) {
      const id = `${output.txid}:${output.vout}`
      const before = known.get(id)

      // A confirmed height wins over an unconfirmed sighting.
      if (!before || (before.height === null && output.height !== null)) {
        known.set(id, output)
      }
    }

    current.outputs = [...known.values()]

    if (!current.reportedBy.includes(name)) {
      current.reportedBy.push(name)
    }

    result.set(item.address, current)
  }

  /**
   * Reads the transactions fresh from the data services, in order, until two
   * different operators have answered for every one of them. Nothing here
   * comes from a cache that another service filled: each answer is the
   * service's own, so two answers are two opinions. A transaction fewer than
   * two operators answered for comes back with fewer than two entries.
   */
  async confirmTransactions(txids: string[]): Promise<Confirmations> {
    const result: Confirmations = new Map<string, OperatorFact[]>(
      [...new Set(txids)].map((txid) => [txid, []])
    )
    const silent = new Map<string, number>()

    result.silent = silent

    const notFoundBy = new Map<string, Set<string>>()

    result.notFound = new Map()

    // Two entries that point at one endpoint are one operator, not two.
    const answered = new Map<string, Set<string>>()

    // Capture reads the data services in `chainProviders` only.
    for (const entry of this.entries) {
      const lacking = [...result]
        .filter(([, answers]) => answers.length < GATE_OPERATORS)
        .map(([txid]) => txid)

      if (!lacking.length) {
        break
      }

      if (
        !entry.service.readTransactions ||
        entry.skipped ||
        !(await entry.guard.hasRoom())
      ) {
        continue
      }

      const refused = new Set<string>()
      const facts = await this.attempt(entry, () =>
        entry.service.readTransactions!(lacking, refused)
      )

      if (facts) {
        for (const txid of refused) {
          if (!facts.some((fact) => fact.txid === txid)) {
            const by = notFoundBy.get(txid) ?? new Set<string>()

            by.add(entry.endpoint)
            notFoundBy.set(txid, by)
            result.notFound!.set(txid, by.size)
          }
        }

        for (const txid of lacking) {
          if (!facts.some((fact) => fact.txid === txid)) {
            silent.set(txid, (silent.get(txid) ?? 0) + 1)
          }
        }
      }

      for (const fact of facts ?? []) {
        const answers = result.get(fact.txid)

        if (
          answers &&
          !answers.some((item) => item.operator === entry.service.name) &&
          !answered.get(fact.txid)?.has(entry.endpoint)
        ) {
          const seen = answered.get(fact.txid) ?? new Set<string>()

          seen.add(entry.endpoint)
          answered.set(fact.txid, seen)
          answers.push({ operator: entry.service.name, fact })
        }
      }
    }

    return result
  }

  /** The chain tip from the first service that can answer. */
  async tip(): Promise<{ height: number; provider: ChainProviderName } | undefined> {
    for (const entry of this.entries) {
      if (entry.skipped || !(await entry.guard.hasRoom())) {
        continue
      }

      const height = await this.attempt(entry, () => entry.service.tip())

      if (height !== undefined) {
        return { height, provider: entry.service.name }
      }
    }

    return undefined
  }

  /**
   * Whether addresses have transaction history, for the issuance check. The
   * services are asked in order, several addresses per call where the service
   * allows it. An address one service cannot answer for, or answers in a way
   * that is not understood, goes to the next one; an address no service can
   * answer for is missing from the result. Only addresses up to the first one
   * with no history are needed, so the reading stops there.
   */
  async addressHistory(addresses: string[]): Promise<Map<string, HistoryAnswer>> {
    // No job calls beginRun on the reader that checks addresses for reuse, so
    // every check starts with the services that are not cooling down.
    this.beginRun()

    const result = new Map<string, HistoryAnswer>()

    for (const entry of this.entries) {
      if (!stillNeeded(addresses, result).length) {
        break
      }

      if (
        !entry.service.history ||
        entry.skipped ||
        !(await entry.guard.hasRoom())
      ) {
        continue
      }

      const needed = stillNeeded(addresses, result)
      // Bitails makes one request per address: each answer is kept as it comes,
      // so a later failure cannot drop it, and a retry repeats only one call.
      const size = entry.service.historyBatch ?? entry.service.maxBatch

      for (let start = 0; start < needed.length; start += size) {
        const batch = needed.slice(start, start + size)
        const answers = await this.attempt(entry, () => entry.service.history!(batch))

        // No answer at all: the rest goes to the next service.
        if (!answers?.size) {
          break
        }

        for (const address of batch) {
          const used = answers.get(address)

          if (used !== undefined && !result.has(address)) {
            result.set(address, { used, operator: entry.service.name })
          }
        }

        // An address with no history ends the reading: it is the one handed out.
        if (batch.some((address) => answers.get(address) === false)) {
          break
        }
      }
    }

    return result
  }

  /**
   * Runs one call and applies the documented rules for its failure. Returns
   * undefined when the service cannot answer and the next one should be tried.
   */
  private async attempt<T>(entry: Entry, run: () => Promise<T>): Promise<T | undefined> {
    for (let tries = 0; tries < 2; tries += 1) {
      try {
        return await run()
      } catch (error) {
        const action = await this.handle(entry, error)

        if (action !== "retry") {
          return undefined
        }
      }
    }

    return undefined
  }

  private async handle(entry: Entry, error: unknown): Promise<"retry" | "next"> {
    const name = entry.service.name
    // The live link says what matters itself; a read that skipped it is a debug line.
    const warn = (message: string) =>
      name === "electrumr" ? this.logger?.debug?.(message) : this.logger?.warn(message)

    if (!(error instanceof ChainError)) {
      warn(`${name}: ${(error as Error).message}`)
      // A service that hangs would otherwise cost a full timeout for every batch.
      entry.skipped = true

      return "next"
    }

    if (error.kind === "cooldown" || error.kind === "no_room") {
      return "next"
    }

    if (error.kind === "unavailable") {
      entry.skipped = true

      const now = this.now()

      // One reader serves a provider for the whole process.
      if (entry.noticedAt === undefined || now - entry.noticedAt >= NOTICE_MS) {
        entry.noticedAt = now
        this.logger?.debug?.(`${error.message}.`)
      }

      return "next"
    }

    if (error.kind !== "http") {
      warn(`${name}: ${error.message}`)

      if (error.kind === "network") {
        entry.skipped = true
      }

      return "next"
    }

    const status = error.status
    const text = JSON.stringify(error.body ?? "")

    if (status === 409) {
      // A continuation went stale: start again from the beginning.
      return "retry"
    }

    if (status === 401 && "dropKey" in entry.service) {
      if (!entry.keyWarned) {
        entry.keyWarned = true
        this.logger?.warn(`${name} refused the configured key. Continuing without it.`)
      }

      ;(entry.service as WocClient).dropKey()

      return "retry"
    }

    if (status === 429) {
      if (name === "bananablocks" && /server busy/i.test(text)) {
        return await this.waitThenRetry(entry, error.retryAfter ?? 5)
      }

      if (name === "bananablocks") {
        // "rate limit exceeded": wait at least one minute.
        await entry.guard.coolDown(60)
      } else {
        await this.strike(entry)
      }

      entry.skipped = true

      return "next"
    }

    if (status === 503 && error.retryAfter) {
      return await this.waitThenRetry(entry, error.retryAfter)
    }

    this.logger?.warn(`${name} answered ${status}. Trying the next service.`)

    return "next"
  }

  private async waitThenRetry(entry: Entry, seconds: number): Promise<"retry" | "next"> {
    if (seconds > MAX_WAIT_SECONDS) {
      await entry.guard.coolDown(seconds)
      entry.skipped = true

      return "next"
    }

    await this.sleep(seconds * 1000)

    return "retry"
  }

  /**
   * The body and window of a 429 from these services are not documented: skip
   * the service for the run, and cool it down for a minute after two runs in
   * a row.
   */
  private async strike(entry: Entry): Promise<void> {
    const id = `strike:${entry.service.name}`
    const now = this.now()
    const previous = await this.store.getWindow(id)
    const recent = previous?.value !== null && previous?.value !== undefined && now - Number(previous.value) < 45_000

    await this.store.setWindow(id, { value: String(now) })

    if (recent) {
      await entry.guard.coolDown(60)
    }
  }
}
