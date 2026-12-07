import { send } from "./http"
import {
  AddressObservation,
  ChainError,
  ChainService,
  ClientOptions,
  HttpResult,
  ObservedOutput,
  TxFact,
  Vout,
  WatchedAddress,
} from "./types"

/** The other services take 20; Bitails documents no limit, so we start there. */
const START_BATCH = 20

interface Unspent {
  txid?: string
  vout?: number
  satoshis?: number
  blockheight?: number | null
  confirmations?: number
}

interface Entry {
  address?: string
  unspent?: Unspent[]
}

export class BitailsClient implements ChainService {
  readonly name = "bitails" as const
  /** One request per address: the reader sends them one at a time. */
  readonly historyBatch = 1
  private batchSize = START_BATCH

  constructor(private readonly options: ClientOptions) {}

  get maxBatch(): number {
    return this.batchSize
  }

  dropKey(): void {
    this.options.apiKey = undefined
  }

  private call(path: string, json?: unknown, accept: number[] = []) {
    return send(
      this.options.fetch,
      this.options.hooks,
      this.options.timeoutMs,
      `${this.options.baseUrl}${path}`,
      {
        method: json === undefined ? "GET" : "POST",
        headers: this.options.apiKey ? { apikey: this.options.apiKey } : {},
        json,
      },
      accept
    )
  }

  async tip(): Promise<number> {
    const { body } = await this.call("/network/info")
    const blocks = (body as { blocks?: unknown })?.blocks

    if (!Number.isInteger(blocks) || (blocks as number) <= 0) {
      throw new ChainError("The chain tip answer was not understood", "parse")
    }

    return blocks as number
  }

  /**
   * Transaction history for the issuance check, one address at a time with
   * `GET /address/{address}/history?limit=1` (Bitails "Get History of
   * Address"). The multi-address history route returns one combined list
   * that does not say which address each entry belongs to, so it cannot look
   * ahead. The reader sends one address per call. Given several, they are
   * read in order and the reading stops at the first one with no history,
   * the one handed out, or at the first answer that is not understood, which
   * goes to the next service. A call that fails after others were answered
   * ends the reading and keeps those answers; only a failure with nothing
   * read is thrown.
   */
  async history(addresses: string[]): Promise<Map<string, boolean>> {
    const answers = new Map<string, boolean>()

    for (const address of addresses) {
      let reply: HttpResult

      try {
        reply = await this.call(`/address/${address}/history?limit=1`, undefined, [404])
      } catch (error) {
        if (!answers.size) {
          throw error
        }

        break
      }

      const { status, body } = reply
      // Not in the documentation: a 404 is read as an address Bitails never
      // saw. It can only hand the address out.
      const used = status === 404 ? false : historyVerdict(body, address)

      if (used === undefined) {
        break
      }

      answers.set(address, used)

      if (!used) {
        break
      }
    }

    return answers
  }

  /**
   * One call per transaction (`GET /tx/{txid}`), inside the same pacing as
   * every other call. An output whose script came back partial cannot match.
   * A transaction Bitails does not know, or whose output list it marks as
   * partial, is left out.
   */
  async readTransactions(txids: string[], notFound?: Set<string>): Promise<TxFact[]> {
    const facts: TxFact[] = []

    for (const txid of txids) {
      const { status, body } = await this.call(`/tx/${txid}`, undefined, [404])

      if (status === 404) {
        notFound?.add(txid)

        continue
      }

      if (!body || typeof body !== "object") {
        continue
      }

      const tx = body as {
        txid?: unknown
        blockhash?: unknown
        blockheight?: unknown
        confirmations?: unknown
        partialOutputs?: unknown
        outputs?: {
          index?: unknown
          satoshis?: unknown
          script?: unknown
          partialScript?: unknown
        }[]
      }

      // A list Bitails says is partial may leave our output out: it is no answer.
      if (tx.txid !== txid || !Array.isArray(tx.outputs) || tx.partialOutputs === true) {
        continue
      }

      const vouts: Vout[] = []

      for (const out of tx.outputs) {
        if (
          out?.partialScript === true ||
          typeof out?.script !== "string" ||
          !Number.isInteger(out.index) ||
          !Number.isInteger(out.satoshis)
        ) {
          continue
        }

        vouts.push({
          n: out.index as number,
          satoshis: out.satoshis as number,
          script: out.script.toLowerCase(),
        })
      }

      const mined = Number.isInteger(tx.blockheight) && (tx.blockheight as number) > 0

      facts.push({
        txid,
        height: mined ? (tx.blockheight as number) : null,
        ...(typeof tx.blockhash === "string" && tx.blockhash
          ? { blockHash: tx.blockhash.toLowerCase() }
          : {}),
        ...(Number.isInteger(tx.confirmations) ? { confirmations: tx.confirmations as number } : {}),
        vouts,
      })
    }

    return facts
  }

  async readAddresses(batch: WatchedAddress[]): Promise<AddressObservation[]> {
    const out: AddressObservation[] = []

    for (let start = 0; start < batch.length; start += this.batchSize) {
      out.push(...(await this.readChunk(batch.slice(start, start + this.batchSize))))
    }

    return out
  }

  private async readChunk(chunk: WatchedAddress[]): Promise<AddressObservation[]> {
    if (chunk.length === 1) {
      return [await this.readOne(chunk[0])]
    }

    try {
      const { body } = await this.call("/address/unspent/multi", {
        addresses: chunk.map((item) => item.address),
      })

      if (!Array.isArray(body)) {
        throw new ChainError("The unspent answer was not understood", "parse")
      }

      const entries = new Map<string, Entry>()

      for (const entry of body as Entry[]) {
        if (entry?.address) {
          entries.set(entry.address, entry)
        }
      }

      return chunk.map((item) => ({
        address: item.address,
        outputs: parseUnspent(entries.get(item.address)?.unspent),
      }))
    } catch (error) {
      const status = (error as ChainError).status

      // The batch size is not documented: halve it when the service refuses.
      if (status !== undefined && status >= 400 && status < 500 && status !== 404 && status !== 429) {
        this.batchSize = Math.max(1, Math.floor(chunk.length / 2))

        const middle = Math.ceil(chunk.length / 2)

        return [
          ...(await this.readChunk(chunk.slice(0, middle))),
          ...(await this.readChunk(chunk.slice(middle))),
        ]
      }

      throw error
    }
  }

  private async readOne(item: WatchedAddress): Promise<AddressObservation> {
    const { status, body } = await this.call(`/address/${item.address}/unspent`, undefined, [404])

    // 404: not known to Bitails.
    if (status === 404) {
      return { address: item.address, outputs: [] }
    }

    return {
      address: item.address,
      outputs: parseUnspent((body as Entry | null)?.unspent),
    }
  }
}

function parseUnspent(list: Unspent[] | undefined): ObservedOutput[] {
  const outputs: ObservedOutput[] = []

  for (const item of list ?? []) {
    if (
      typeof item.txid !== "string" ||
      !Number.isInteger(item.vout) ||
      !Number.isInteger(item.satoshis)
    ) {
      continue
    }

    // Whether the lists include mempool outputs is not documented: an entry
    // without a block height, or with no confirmations, is unconfirmed.
    const confirmed =
      Number.isInteger(item.blockheight) &&
      (item.blockheight as number) > 0 &&
      (item.confirmations ?? 1) > 0

    outputs.push({
      txid: item.txid,
      vout: item.vout as number,
      satoshis: item.satoshis as number,
      height: confirmed ? (item.blockheight as number) : null,
    })
  }

  return outputs
}

const TXID = /^[0-9a-f]{64}$/i

/**
 * True when the history lists a transaction, false when its list is empty,
 * undefined when the answer is not understood. The documented answer is a
 * list with one `{ address, scripthash, histories }` entry.
 */
function historyVerdict(body: unknown, address: string): boolean | undefined {
  let record: unknown = body

  if (Array.isArray(body)) {
    if (!body.length) {
      return false
    }

    record =
      body.find((item) => (item as { address?: unknown })?.address === address) ??
      (body.length === 1 && (body[0] as { address?: unknown })?.address === undefined ? body[0] : undefined)
  }

  if (!record || typeof record !== "object") {
    return undefined
  }

  const named = (record as { address?: unknown }).address

  // An answer about another address is not understood.
  if (named !== undefined && named !== address) {
    return undefined
  }

  const histories = (record as { histories?: unknown }).histories

  if (!Array.isArray(histories)) {
    return undefined
  }

  if (!histories.length) {
    return false
  }

  return histories.some((item) => typeof item?.txid === "string" && TXID.test(item.txid))
    ? true
    : undefined
}
