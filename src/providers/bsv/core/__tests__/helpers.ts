import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { AddressRow } from "../../../../modules/bsv-payment/store"
import { BsvOptions } from "../../types"
import { OperatorFact } from "../../utils/chain/reader"
import { ObservedOutput } from "../../utils/chain/types"
import { deriveAddress, parseXpub, scriptForAddress } from "../../utils/xpub"
import BsvProviderService from "../../services/bsv-provider"

/** Account key of BIP32 test vector 1 (m/0H/1/2H). */
export const XPUB =
  "xpub6D4BDPcP2GT577Vvch3R8wDkScZWzQzMMUm3PWbmWvVJrZwQY4VUNgqFJPMM3No2dFDFGTsxxpG5uJh7n7epu4trkrX7x7DogT5Uv6fcLW5"
/** A second account, for tests with two stores. */
export const OTHER_XPUB =
  "xpub6DF8uhdarytz3FWdA8TvFSvvAh8dP3283MY7p2V4SeE2wyWmG5mg5EwVvmdMVCQcoNJxGoWaU9DCWh89LojfZ537wTfunKau47EL2dhHKon"

export const account = parseXpub(XPUB)
export const addressAt = (index: number) => deriveAddress(account, index).address

export const BSV_PRICE = 100_000

export const baseOptions: BsvOptions = { xpub: XPUB }

export const buildContainer = () =>
  ({
    logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
    paymentSessionService: { list: jest.fn(), update: jest.fn() },
  }) as any

export const buildRates = (price = BSV_PRICE) => ({
  quotes: jest.fn().mockReturnValue(true),
  currencies: ["USD", "EUR"],
  getRate: jest
    .fn()
    .mockImplementation(async () => ({ price, source: "bananablocks", time: Date.now() })),
})

/**
 * A stand-in for the reader's issuance check. `used` says what the services'
 * transaction history shows for an address (undefined: no service could
 * answer). Like the reader, it stops at the first address with no history.
 * Its reads of an address answer that nothing was paid.
 */
export const buildReader = (
  used: (address: string) => boolean | undefined = () => false,
  operator = "whatsonchain"
) => ({
  beginRun: jest.fn(),
  readAddresses: jest.fn(
    async (watched: { address: string }[]) =>
      new Map(
        watched.map(({ address }) => [
          address,
          { outputs: [] as ObservedOutput[], reportedBy: [operator], complete: true },
        ])
      )
  ),
  addressHistory: jest
    .fn()
    .mockImplementation(async (addresses: string[]) => {
      const answers = new Map<string, { used: boolean; operator: string }>()

      for (const address of addresses) {
        const answer = used(address)

        if (answer !== undefined) {
          answers.set(address, { used: answer, operator })
        }

        if (answer === false) {
          break
        }
      }

      return answers
    }),
})

export const buildProvider = (
  options: Partial<BsvOptions> = {},
  extras: { rates?: any; reader?: any; store?: MemoryStore; container?: any } = {}
) => {
  const container = extras.container ?? buildContainer()
  const store = extras.store ?? new MemoryStore()
  const rates = extras.rates ?? buildRates()
  const reader = extras.reader ?? buildReader()
  const provider = new BsvProviderService(container, { ...baseOptions, ...options })

  // The store, the reader and the rates are built lazily from Medusa's own
  // connection, so they are swapped out here rather than mocking modules.
  ;(provider as any).store_ = store
  ;(provider as any).reader_ = reader
  ;(provider as any).rates_ = rates

  return { provider, store, rates, reader, container }
}

/** A payment row as the provider writes it, with overrides. */
export const row = (overrides: Partial<AddressRow> = {}): AddressRow => ({
  id: addressAt(0),
  xpub_id: account.id,
  derivation_index: 0,
  idempotency_key: "payses_1",
  sequence_no: 0,
  session_id: null,
  issued_at: Date.now() - 1000,
  issued_height: null,
  fiat_amount: 100,
  currency_code: "usd",
  bsv_price: BSV_PRICE,
  price_source: "bananablocks",
  price_time: Date.now(),
  expected_satoshis: 100_000,
  price_locked_until: Date.now() + 600_000,
  quote_version: 0,
  status: "new",
  settled_at: null,
  canceled_at: null,
  captured_at: null,
  paid_satoshis: 0,
  paid_fiat: 0,
  confirmations: 0,
  txid: null,
  next_check_at: Date.now(),
  watch_until: Date.now() + 7 * 86_400_000,
  last_checked_at: null,
  observed_seq: 0,
  applied_seq: 0,
  last_emitted_at: null,
  observed_at: null,
  requote_pending: false,
  ...overrides,
})

export const settledRow = (overrides: Partial<AddressRow> = {}) =>
  row({
    status: "settled",
    settled_at: Date.now(),
    confirmations: 2,
    paid_satoshis: 100_000,
    paid_fiat: 100,
    txid: "tx",
    ...overrides,
  })

export const seed = async (store: MemoryStore, ...rows: AddressRow[]) => {
  for (const item of rows) {
    await store.insertAddress(item)
  }
}

export const sessionInput = (extra: Record<string, unknown> = {}) => ({
  data: { session_id: "payses_1", ...extra },
  context: { idempotency_key: "payses_1" },
})

/** Records a counted output on an address, as the check job does. */
export const countOutput = async (
  store: MemoryStore,
  address: string,
  satoshis: number,
  height: number | null = null,
  txid = "tx"
) => {
  await store.claimOutput({
    id: `${txid}:0`,
    txid,
    vout: 0,
    address,
    satoshis,
    block_height: height,
    first_seen_at: Date.now(),
    reported_by: "whatsonchain",
    kind: "counted",
  })
}

/**
 * A stand-in for `reader.confirmTransactions` with two operators that tell
 * the truth about the outputs in `observed` (read when called, so a test can
 * change them) at the tip `tip()` gives.
 */
export const truthfulOperators =
  (observed: Record<string, ObservedOutput[]>, tip: () => Promise<number>) =>
  async (txids: string[]) => {
    const height = await tip()
    const result = new Map<string, OperatorFact[]>()

    for (const txid of txids) {
      const answers: OperatorFact[] = []

      for (const operator of ["whatsonchain", "bananablocks"] as const) {
        for (const [address, list] of Object.entries(observed)) {
          const found = list.filter((item) => item.txid === txid)

          if (found.length) {
            answers.push({
              operator,
              fact: {
                txid,
                height: found[0].height,
                blockHash: found[0].height === null ? undefined : `hash${found[0].height}`,
                confirmations: found[0].height === null ? 0 : height - found[0].height + 1,
                vouts: found.map((item) => ({
                  n: item.vout,
                  satoshis: item.satoshis,
                  script: scriptForAddress(address),
                })),
              },
            })
          }
        }
      }

      result.set(txid, answers)
    }

    return result
  }
