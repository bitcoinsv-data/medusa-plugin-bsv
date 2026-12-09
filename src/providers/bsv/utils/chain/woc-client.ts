import { bsvDecimalToSatoshis } from "../amounts"
import type { BsvNetwork } from "../xpub"
import { send } from "./http"
import {
  AddressObservation,
  ChainError,
  ChainService,
  ClientOptions,
  ObservedOutput,
  TxFact,
  Vout,
  WatchedAddress,
} from "./types"
import { ChainProviderName } from "../../types"

/** Both services take at most 20 addresses or transaction ids per bulk call. */
const BULK = 20

type Kind = "whatsonchain" | "bananablocks"

interface HistoryItem {
  tx_hash?: string
  height?: number
}

interface HistoryEntry {
  address?: string
  unconfirmed?: { result?: HistoryItem[]; error?: string }
  confirmed?: { result?: HistoryItem[]; error?: string }
}

const UNRELIABLE = /unconfirmed balance unavailable|truncated/i
const TXID = /^[0-9a-f]{64}$/i
/**
 * Not in the documentation: WhatsOnChain's single confirmed history route can
 * answer "Not Found" for an address with no transactions. An empty half with
 * this error counts as empty, which can only hand the address out.
 */
const NOT_FOUND = /^not found$/i

type Half = "listed" | "empty" | "unclear"

/** What one half (confirmed or unconfirmed) of a bulk history entry says. */
function readHalf(half: HistoryEntry["confirmed"], confirmed: boolean): Half {
  if (!half || typeof half !== "object") {
    return "unclear"
  }

  const result = (half as { result?: unknown }).result
  const error = (half as { error?: unknown }).error
  const items = Array.isArray(result) ? (result as HistoryItem[]) : []

  // One transaction listed is history, whatever the error says ("truncated" keeps a list).
  if (
    items.some(
      (item) =>
        typeof item?.tx_hash === "string" &&
        TXID.test(item.tx_hash) &&
        (!confirmed || (Number.isInteger(item.height) && (item.height as number) > 0))
    )
  ) {
    return "listed"
  }

  if (items.length) {
    return "unclear"
  }

  if (Array.isArray(result) && (error === undefined || error === null || error === "")) {
    return "empty"
  }

  if (result !== undefined && result !== null && !Array.isArray(result)) {
    return "unclear"
  }

  return typeof error === "string" && NOT_FOUND.test(error.trim()) ? "empty" : "unclear"
}

/**
 * True when either half lists a transaction, false when both halves are
 * complete and empty, undefined when the answer proves neither.
 */
function historyVerdict(entry: HistoryEntry, unreliable: boolean): boolean | undefined {
  const confirmed = readHalf(entry.confirmed, true)
  const unconfirmed = readHalf(entry.unconfirmed, false)

  if (confirmed === "listed" || unconfirmed === "listed") {
    return true
  }

  if (confirmed === "empty" && unconfirmed === "empty" && !unreliable) {
    return false
  }

  return undefined
}

/**
 * Client for the WhatsOnChain API and for BananaBlocks' WhatsOnChain
 * compatible API, which serves the same routes and shapes. For BananaBlocks
 * the base URL is the API root; the compatible routes live under `/bsv/main`
 * (`/bsv/test` on the test network) and its own routes (tip, prices) under the root.
 */
export class WocClient implements ChainService {
  readonly maxBatch = BULK
  readonly name: ChainProviderName

  /** Shared with the other clients: parsed outputs of transactions already read. */
  constructor(
    private readonly kind: Kind,
    private readonly options: ClientOptions,
    private readonly txCache: Map<string, Vout[]>,
    private readonly network: BsvNetwork = "main"
  ) {
    this.name = kind
  }

  /** Drops the key, e.g. after the service refused it. */
  dropKey(): void {
    this.options.apiKey = undefined
  }

  private get compatBase(): string {
    return this.kind === "bananablocks"
      ? `${this.options.baseUrl}/bsv/${this.network}`
      : this.options.baseUrl
  }

  private headers(): Record<string, string> {
    const key = this.options.apiKey

    if (!key) {
      return {}
    }

    return this.kind === "bananablocks"
      ? { authorization: `Bearer ${key}` }
      : { authorization: key }
  }

  private call(
    path: string,
    json?: unknown,
    accept: number[] = [],
    native = false
  ) {
    const base = native ? this.options.baseUrl : this.compatBase

    return send(
      this.options.fetch,
      this.options.hooks,
      this.options.timeoutMs,
      `${base}${path}`,
      { method: json === undefined ? "GET" : "POST", headers: this.headers(), json },
      accept
    )
  }

  async tip(): Promise<number> {
    const { body } =
      this.kind === "bananablocks"
        ? await this.call("/stats/summary", undefined, [], true)
        : await this.call("/chain/info")
    const height =
      this.kind === "bananablocks"
        ? (body as { block_height?: unknown })?.block_height
        : (body as { blocks?: unknown })?.blocks

    if (!Number.isInteger(height) || (height as number) <= 0) {
      throw new ChainError("The chain tip answer was not understood", "parse")
    }

    return height as number
  }

  /**
   * Transaction history for the issuance check, from the bulk history call
   * the sweep already uses (at most 20 addresses, WhatsOnChain "Bulk
   * History"). The used flag (`/address/<a>/used`) is never asked: it can
   * answer true for addresses with no transactions.
   */
  async history(addresses: string[]): Promise<Map<string, boolean>> {
    const { body, headers } = await this.call("/addresses/history/all", { addresses })

    if (!Array.isArray(body)) {
      throw new ChainError("The address history answer was not understood", "parse")
    }

    // The mirror's header: its mempool half cannot be vouched for.
    const unreliable = headers.get("x-bb-unconfirmed-reliable")?.toLowerCase() === "false"
    const answers = new Map<string, boolean>()
    const seen = new Set<string>()

    for (const entry of body as HistoryEntry[]) {
      const address = entry?.address

      if (typeof address !== "string" || !addresses.includes(address)) {
        continue
      }

      // An address listed twice is not understood.
      if (seen.has(address)) {
        answers.delete(address)
        continue
      }

      seen.add(address)

      const used = historyVerdict(entry, unreliable)

      if (used !== undefined) {
        answers.set(address, used)
      }
    }

    return answers
  }

  async readAddresses(batch: WatchedAddress[]): Promise<AddressObservation[]> {
    const { body, headers } = await this.call("/addresses/history/all", {
      addresses: batch.map((item) => item.address),
    })

    if (!Array.isArray(body)) {
      throw new ChainError("The address history answer was not understood", "parse")
    }

    const unreliableHeader =
      headers.get("x-bb-unconfirmed-reliable")?.toLowerCase() === "false"
    const entries = new Map<string, HistoryEntry>()

    for (const entry of body as HistoryEntry[]) {
      if (entry?.address) {
        entries.set(entry.address, entry)
      }
    }

    // Heights come from the confirmed half; a transaction in both halves is confirmed.
    const heights = new Map<string, Map<string, number | null>>()
    const needed = new Set<string>()
    const partial = new Set<string>()

    for (const item of batch) {
      const entry = entries.get(item.address)
      const found = new Map<string, number | null>()

      heights.set(item.address, found)

      for (const tx of entry?.confirmed?.result ?? []) {
        if (tx.tx_hash && Number.isInteger(tx.height)) {
          found.set(tx.tx_hash, tx.height as number)
        }
      }

      const unconfirmedError = entry?.unconfirmed?.error ?? ""

      // A half the service cannot vouch for adds nothing and proves nothing.
      if (unreliableHeader || UNRELIABLE.test(unconfirmedError)) {
        partial.add(item.address)
        continue
      }

      for (const tx of entry?.unconfirmed?.result ?? []) {
        if (tx.tx_hash && !found.has(tx.tx_hash)) {
          found.set(tx.tx_hash, null)
        }
      }
    }

    for (const found of heights.values()) {
      for (const txid of found.keys()) {
        if (!this.txCache.has(txid)) {
          needed.add(txid)
        }
      }
    }

    await this.loadTransactions([...needed])

    return batch.map((item) => {
      const outputs: ObservedOutput[] = []

      for (const [txid, height] of heights.get(item.address) ?? []) {
        for (const vout of this.txCache.get(txid) ?? []) {
          if (vout.script === item.script) {
            outputs.push({ txid, vout: vout.n, satoshis: vout.satoshis, height })
          }
        }
      }

      return {
        address: item.address,
        outputs,
        ...(partial.has(item.address) ? { partial: true } : {}),
      }
    })
  }

  private async loadTransactions(txids: string[]): Promise<void> {
    for (let start = 0; start < txids.length; start += BULK) {
      const chunk = txids.slice(start, start + BULK)

      try {
        const { body } = await this.call("/txs", { txids: chunk })

        if (!Array.isArray(body)) {
          throw new ChainError("The transactions answer was not understood", "parse")
        }

        for (const tx of body) {
          this.remember(tx)
        }

        for (const txid of chunk) {
          if (!this.txCache.has(txid)) {
            throw new ChainError("A transaction was missing from the answer", "parse")
          }
        }
      } catch (error) {
        // The mirror's bulk route has a note its documentation does not show:
        // a failing bulk call falls back to single reads on the same service.
        if (this.kind !== "bananablocks" || (error as ChainError).kind === "cooldown") {
          throw error
        }

        for (const txid of chunk) {
          if (!this.txCache.has(txid)) {
            const { body } = await this.call(`/tx/hash/${txid}`)

            this.remember(body)
          }
        }
      }
    }
  }

  /**
   * Reads transactions with the bulk route, 20 at a time, for the capture
   * gate. This never reads or writes the transaction cache: a second opinion
   * that came from the first one's cache would be a copy.
   */
  async readTransactions(txids: string[], notFound?: Set<string>): Promise<TxFact[]> {
    const facts: TxFact[] = []

    for (let start = 0; start < txids.length; start += BULK) {
      const chunk = txids.slice(start, start + BULK)
      let records: unknown[]

      try {
        const { body } = await this.call("/txs", { txids: chunk })

        if (!Array.isArray(body)) {
          throw new ChainError("The transactions answer was not understood", "parse")
        }

        records = body
      } catch (error) {
        if (this.kind !== "bananablocks" || (error as ChainError).kind === "cooldown") {
          throw error
        }

        // The mirror's bulk route may fail where its single route works.
        records = []

        for (const txid of chunk) {
          const { status, body } = await this.call(`/tx/hash/${txid}`, undefined, [404])

          if (status === 404) {
            notFound?.add(txid)
          } else if (body && typeof body === "object") {
            records.push(body)
          }
        }
      }

      for (const record of records) {
        const named = record as { txid?: unknown; error?: unknown } | null

        // WhatsOnChain's own word for a transaction nobody has seen.
        if (
          typeof named?.txid === "string" &&
          chunk.includes(named.txid) &&
          typeof named.error === "string" &&
          /^(unknown|not found)$/i.test(named.error.trim())
        ) {
          notFound?.add(named.txid)

          continue
        }

        const fact = factFrom(record)

        if (fact && chunk.includes(fact.txid)) {
          facts.push(fact)
        }
      }
    }

    return facts
  }

  private remember(tx: unknown): void {
    const record = tx as { txid?: string; vout?: unknown }

    if (!record?.txid || !Array.isArray(record.vout)) {
      throw new ChainError("A transaction answer was not understood", "parse")
    }

    if (this.txCache.size > 20_000) {
      this.txCache.clear()
    }

    this.txCache.set(record.txid, parseVouts(record.vout))
  }
}

interface RawVout {
  value?: number
  n?: number
  scriptPubKey?: { hex?: string; isTruncated?: boolean }
}

/** The outputs of a transaction answer that a plain address script could match. */
export function parseVouts(vout: unknown[]): Vout[] {
  const vouts: Vout[] = []

  for (const out of vout as RawVout[]) {
    const script = out?.scriptPubKey

    // A truncated script is over 100 KB and cannot be a plain address script.
    if (
      !script?.hex ||
      script.isTruncated ||
      !Number.isInteger(out.n) ||
      out.value === undefined
    ) {
      continue
    }

    vouts.push({
      n: out.n as number,
      satoshis: bsvDecimalToSatoshis(out.value),
      script: script.hex.toLowerCase(),
    })
  }

  return vouts
}

function factFrom(record: unknown): TxFact | undefined {
  const tx = record as {
    txid?: unknown
    vout?: unknown
    blockheight?: unknown
    blockhash?: unknown
    confirmations?: unknown
  }

  if (typeof tx?.txid !== "string" || !Array.isArray(tx.vout)) {
    return undefined
  }

  const mined = Number.isInteger(tx.blockheight) && (tx.blockheight as number) > 0
  let vouts: Vout[]

  try {
    vouts = parseVouts(tx.vout)
  } catch {
    // An answer that cannot be read counts as no answer.
    return undefined
  }

  return {
    txid: tx.txid,
    height: mined ? (tx.blockheight as number) : null,
    ...(typeof tx.blockhash === "string" && tx.blockhash ? { blockHash: tx.blockhash.toLowerCase() } : {}),
    ...(Number.isInteger(tx.confirmations) ? { confirmations: tx.confirmations as number } : {}),
    vouts,
  }
}
