import { BsvStore } from "../../../modules/bsv-payment/store"
import { PriceProviderConfig, PriceProviderName } from "../types"
import { ServiceGuard } from "./chain/guard"
import { send } from "./chain/http"
import { DEFAULT_BASE_URLS } from "./chain/reader"
import { ChainError } from "./chain/types"

/** Where each price source is read. Prices always come from the live services. */
const PRICE_BASE_URLS: Record<PriceProviderName, string> = {
  coingecko: "https://api.coingecko.com/api/v3",
  bananablocks: DEFAULT_BASE_URLS.bananablocks,
  whatsonchain: DEFAULT_BASE_URLS.whatsonchain,
}

export const DEFAULT_PRICE_PROVIDERS: PriceProviderName[] = ["coingecko", "bananablocks"]

/** Id of Bitcoin SV on CoinGecko. */
const COINGECKO_ID = "bitcoin-cash-sv"
/** Fiat currencies CoinGecko's price route quotes. */
const COINGECKO_CURRENCIES = [
  "usd", "aed", "ars", "aud", "bdt", "bhd", "bmd", "brl", "cad", "chf", "clp", "cny",
  "czk", "dkk", "eur", "gbp", "gel", "hkd", "huf", "idr", "ils", "inr", "jpy", "krw",
  "kwd", "lkr", "mmk", "mxn", "myr", "ngn", "nok", "nzd", "php", "pkr", "pln", "rub",
  "sar", "sek", "sgd", "thb", "try", "twd", "uah", "vnd", "zar",
]

/** Currencies the BananaBlocks exchange rate route quotes. */
const BANANABLOCKS_CURRENCIES = ["usd", "eur", "gbp", "cad", "aud", "jpy", "cny"]
/** WhatsOnChain quotes USD only. */
const WHATSONCHAIN_CURRENCIES = ["usd"]

/** A quote never rests on a rate older than the default price lock it creates. */
export const MAX_RATE_AGE_MS = 600_000
const CACHE_MS = 60_000
const TIMEOUT_MS = 10_000
/**
 * A price source that fails is skipped for a while: 5 seconds after a first
 * failure, then twice the last
 * wait after each failure in a row, at most 5 minutes.
 */
const BACKOFF_SECONDS = 5
const MAX_BACKOFF_SECONDS = 300

/** Why a source gave no rate. */
const NOT_FOUND = "Exchange rate not found"
const STALE = "Exchange rate is stale"
const NOT_JSON = "Could not decode json|Exchange rate not found"

export interface Rate {
  /** Price of 1 BSV in the currency. */
  price: number
  source: PriceProviderName
  /** Epoch milliseconds the source reports for the rate. */
  time: number
}

export interface RatesOptions {
  providers?: (PriceProviderName | PriceProviderConfig)[]
  store: BsvStore
  fetch?: typeof fetch
  now?: () => number
  sleep?: (ms: number) => Promise<void>
  logger?: { error(message: string): void }
  /** Limits of the data services, shared with the chain reader. */
  limits?: Partial<Record<PriceProviderName, import("../types").ProviderLimits>>
}

export class PriceUnavailableError extends Error {}

interface Source {
  config: PriceProviderConfig
  guard: ServiceGuard
}

/**
 * Prices of 1 BSV in fiat, from the sources in the order they are listed:
 * CoinGecko first, then BananaBlocks by default. Rates are cached for a
 * minute per currency and refused when stale. Each source that gives no
 * usable rate writes one line naming the source, the reason and the pair.
 */
export class RateClient {
  private readonly sources: Source[]
  private readonly cache = new Map<string, { at: number; rate: Rate }>()
  private readonly now: () => number
  private readonly fetchImpl: typeof fetch
  private readonly logger?: { error(message: string): void }

  constructor(private readonly options: RatesOptions) {
    this.now = options.now ?? Date.now
    this.fetchImpl = options.fetch ?? fetch
    this.logger = options.logger

    const deps = {
      store: options.store,
      now: this.now,
      sleep: options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms))),
    }

    this.sources = (options.providers ?? DEFAULT_PRICE_PROVIDERS).map((item) => {
      const config = typeof item === "string" ? { name: item } : item

      return {
        config,
        guard: new ServiceGuard(config.name, options.limits?.[config.name], deps),
      }
    })
  }

  /** Whether any enabled source quotes the currency. */
  quotes(currencyCode: string): boolean {
    const code = currencyCode.toLowerCase()

    return this.sources.some(({ config }) => currenciesOf(config.name).includes(code))
  }

  /** Currency codes the enabled sources quote, upper case. */
  get currencies(): string[] {
    return [...new Set(this.sources.flatMap(({ config }) => currenciesOf(config.name)))].map((code) =>
      code.toUpperCase()
    )
  }

  async getRate(currencyCode: string): Promise<Rate> {
    const code = currencyCode.toLowerCase()
    const cached = this.cache.get(code)

    if (cached && this.now() - cached.at < CACHE_MS && this.fresh(cached.rate)) {
      return cached.rate
    }

    for (const source of this.sources) {
      if (!currenciesOf(source.config.name).includes(code) || (await this.backedOff(source))) {
        continue
      }

      const result = await this.read(source, code)

      if (typeof result !== "string") {
        this.cache.set(code, { at: this.now(), rate: result })

        return result
      }

      this.logger?.error(
        `The ${source.config.name} price source did not answer: ${result} (BSV${code.toUpperCase()})`
      )
    }

    throw new PriceUnavailableError(
      "BSV prices are not available right now. Please try again shortly."
    )
  }

  /**
   * Asks every source that quotes the currency, whatever its backoff, and
   * says what each one gave: nothing, or why it gave no rate.
   */
  async probe(currencyCode: string): Promise<{ name: PriceProviderName; problem?: string }[]> {
    const code = currencyCode.toLowerCase()
    const results: { name: PriceProviderName; problem?: string }[] = []

    for (const source of this.sources) {
      if (currenciesOf(source.config.name).includes(code)) {
        const result = await this.read(source, code).catch((error: Error) => error.message)

        results.push({
          name: source.config.name,
          ...(typeof result === "string" ? { problem: result } : {}),
        })
      }
    }

    return results
  }

  private fresh(rate: Rate): boolean {
    return this.now() - rate.time <= MAX_RATE_AGE_MS
  }

  /** One source's rate, or the reason it gave none. A failed request backs the source off. */
  private async read(source: Source, code: string): Promise<Rate | string> {
    let answer: Rate | string

    try {
      answer = await this.fetchRate(source.config, source.guard, code)
    } catch (error) {
      const failure = error as ChainError

      // A full window or a cooldown is not a request that failed.
      if (failure.kind !== "no_room" && failure.kind !== "cooldown") {
        await this.backOff(source)
      }

      return failure.message
    }

    // An answer with no usable rate is filtered out, and the backoff is left as it is.
    if (typeof answer === "string") {
      return answer
    }

    if (!this.fresh(answer)) {
      return STALE
    }

    // No end time: the row is never purged, so the next failure still follows a success.
    await this.options.store.setWindow(backoffId(source), {
      value: String(BACKOFF_SECONDS),
      until: null,
    })

    return answer
  }

  private async backedOff(source: Source): Promise<boolean> {
    const row = await this.options.store.getWindow(backoffId(source))

    return row?.until !== null && row?.until !== undefined && row.until > this.now()
  }

  private async backOff(source: Source): Promise<void> {
    const previous = await this.options.store.getWindow(backoffId(source))
    const seconds = previous
      ? Math.min(MAX_BACKOFF_SECONDS, (Number(previous.value) || BACKOFF_SECONDS) * 2)
      : BACKOFF_SECONDS

    await this.options.store.setWindow(backoffId(source), {
      value: String(seconds),
      until: this.now() + seconds * 1000,
    })
  }

  private async fetchRate(
    config: PriceProviderConfig,
    guard: ServiceGuard,
    code: string
  ): Promise<Rate | string> {
    const base = (config.baseUrl ?? PRICE_BASE_URLS[config.name]).replace(/\/+$/, "")
    const headers: Record<string, string> = !config.apiKey
      ? {}
      : config.name === "coingecko"
        ? { "x-cg-demo-api-key": config.apiKey }
        : { authorization: config.name === "bananablocks" ? `Bearer ${config.apiKey}` : config.apiKey }

    if (config.name === "coingecko") {
      const { body } = await send(
        this.fetchImpl,
        guard.hooks(),
        TIMEOUT_MS,
        `${base}/simple/price?ids=${COINGECKO_ID}&vs_currencies=${code}&include_last_updated_at=true`,
        { headers }
      )
      if (typeof body === "string") {
        return NOT_JSON
      }

      const record = (body as Record<string, { last_updated_at?: number } & Record<string, number>>)?.[
        COINGECKO_ID
      ]
      const price = record?.[code]
      const updated = record?.last_updated_at

      if (typeof price !== "number" || !(price > 0) || typeof updated !== "number") {
        return NOT_FOUND
      }

      // The time is in Unix seconds.
      return { price, source: "coingecko", time: updated * 1000 }
    }

    if (config.name === "bananablocks") {
      const { body } = await send(
        this.fetchImpl,
        guard.hooks(),
        TIMEOUT_MS,
        `${base}/exchangerate?currency=${code}`,
        { headers }
      )
      if (typeof body === "string") {
        return NOT_JSON
      }

      const record = body as { rate?: number; updated_at?: string; currency?: string }
      const time = Date.parse(record?.updated_at ?? "")

      // A rate is filed under the currency the answer names, as for WhatsOnChain.
      if (
        typeof record?.rate !== "number" ||
        !(record.rate > 0) ||
        !Number.isFinite(time) ||
        String(record.currency ?? "").toLowerCase() !== code
      ) {
        return NOT_FOUND
      }

      return { price: record.rate, source: "bananablocks", time }
    }

    const { body } = await send(
      this.fetchImpl,
      guard.hooks(),
      TIMEOUT_MS,
      `${base}/exchangerate`,
      { headers }
    )
    if (typeof body === "string") {
      return NOT_JSON
    }

    const record = body as { rate?: number; time?: number; currency?: string }

    if (
      typeof record?.rate !== "number" ||
      !(record.rate > 0) ||
      typeof record.time !== "number" ||
      String(record.currency ?? "").toLowerCase() !== code
    ) {
      return NOT_FOUND
    }

    // The time is in Unix seconds.
    return { price: record.rate, source: "whatsonchain", time: record.time * 1000 }
  }
}

/** The window row that holds a price source's backoff, apart from the chain reader's cooldown. */
function backoffId(source: Source): string {
  return `backoff:price:${source.config.name}`
}

function currenciesOf(name: PriceProviderName): string[] {
  return name === "coingecko"
    ? COINGECKO_CURRENCIES
    : name === "bananablocks"
      ? BANANABLOCKS_CURRENCIES
      : WHATSONCHAIN_CURRENCIES
}
