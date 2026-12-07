import { ChainProviderName } from "../../types"

export interface WatchedAddress {
  address: string
  /** Hex of the bare P2PKH locking script of the address. */
  script: string
}

export interface ObservedOutput {
  txid: string
  vout: number
  satoshis: number
  /** Block height, or null while the transaction is in the mempool. */
  height: number | null
}

export interface AddressObservation {
  address: string
  outputs: ObservedOutput[]
  /**
   * Set when the service said it cannot vouch for the unconfirmed half of the
   * answer. Such an answer proves nothing about the mempool, so the next
   * service is asked too.
   */
  partial?: boolean
}

/** A failed call to a data service. */
export class ChainError extends Error {
  constructor(
    message: string,
    readonly kind:
      | "http"
      | "network"
      | "parse"
      | "cooldown"
      | "no_room"
      /** Not something to read in this process now; skipped quietly. */
      | "unavailable",
    readonly status?: number,
    readonly retryAfter?: number,
    readonly body?: unknown
  ) {
    super(message)
  }
}

/**
 * What one data service says about one transaction, read fresh for the
 * capture gate: where it is mined, how deep, and every output it has.
 */
export interface TxFact {
  txid: string
  /** Block height, or null while the service has the transaction unconfirmed. */
  height: number | null
  blockHash?: string
  /** The service's own confirmation count. */
  confirmations?: number
  vouts: Vout[]
}

export interface ChainService {
  readonly name: ChainProviderName
  readonly maxBatch: number
  readAddresses(batch: WatchedAddress[]): Promise<AddressObservation[]>
  tip(): Promise<number>
  /**
   * Whether each address has transaction history, read for the issuance
   * check: true when the service lists at least one confirmed or unconfirmed
   * transaction, false when its complete answer lists none. An address the
   * service could not answer for, or answered in a way that is not
   * understood, is left out, and the next service is asked. Addresses are
   * read in the order given; a service may stop after the first one with no
   * history, as that is the one handed out.
   */
  history?(addresses: string[]): Promise<Map<string, boolean>>
  /**
   * How many addresses the reader sends to `history` in one call; `maxBatch`
   * when not set. A service that makes one request per address takes 1, so
   * each answer is kept and each failure goes through the reader's rules.
   */
  readonly historyBatch?: number
  /**
   * Reads transactions fresh, never from a cache shared with another service.
   * A transaction the service does not know or cannot read is left out.
   * `notFound`, when given, collects the transactions the service said, in
   * so many words, that it does not know (HTTP 404, an "unknown" record, or
   * "No such mempool or blockchain transaction"). A busy answer, a partial
   * or unreadable record is not one.
   */
  readTransactions?(txids: string[], notFound?: Set<string>): Promise<TxFact[]>
}

export interface HttpResult {
  status: number
  headers: Headers
  body: unknown
}

/** Hooks the rate limit guard gives each client. */
export interface ClientHooks {
  /** Called before every HTTP request; throws when the call is not allowed. */
  gate(): Promise<void>
  /** Called with every answer. */
  observe(result: { status: number; headers: Headers }): Promise<void>
  /** Puts the service in a cooldown for this many seconds, for every process. */
  coolDown?(seconds: number): Promise<void>
  /** Throws `no_room`, taking nothing, when this many calls do not fit in the window. */
  room?(count: number): Promise<void>
}

export interface ClientOptions {
  baseUrl: string
  apiKey?: string
  fetch: typeof fetch
  hooks: ClientHooks
  timeoutMs: number
}

export type Vout = { n: number; satoshis: number; script: string }
