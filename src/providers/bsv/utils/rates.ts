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
  logger?: { warn(message: string): void }
  /** Limits of the data services, shared with the chain reader. */
  limits?: Partial<Record<PriceProviderName, import("../types").ProviderLimits>>
}

export class PriceUnavailableError extends Error {}

/**
 * Prices of 1 BSV in fiat, from the sources in the order they are listed:
 * CoinGecko first, then BananaBlocks by default. Rates are cached for a
 * minute per currency and refused when stale.
 */
export class RateClient {
  private readonly sources: { config: PriceProviderConfig; guard: ServiceGuard }[]
  private readonly cache = new Map<string, { at: number; rate: Rate }>()
  private readonly now: () => number
  private readonly fetchImpl: typeof fetch
  private readonly logger?: { warn(message: string): void }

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

    for (const { config, guard } of this.sources) {
      if (!currenciesOf(config.name).includes(code)) {
        continue
      }

      try {
        const rate = await this.fetchRate(config, guard, code)

        if (rate && this.fresh(rate)) {
          this.cache.set(code, { at: this.now(), rate })

          return rate
        }
      } catch (error) {
        const failure = error as ChainError

        if (failure.kind === "http" && failure.status === 429 && config.name === "bananablocks") {
          await guard.coolDown(60)
        }

        this.logger?.warn(`The ${config.name} price source did not answer: ${failure.message}`)
      }
    }

    throw new PriceUnavailableError(
      "BSV prices are not available right now. Please try again shortly."
    )
  }

  private fresh(rate: Rate): boolean {
    return this.now() - rate.time <= MAX_RATE_AGE_MS
  }

  private async fetchRate(
    config: PriceProviderConfig,
    guard: ServiceGuard,
    code: string
  ): Promise<Rate | undefined> {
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
      const record = (body as Record<string, { last_updated_at?: number } & Record<string, number>>)?.[
        COINGECKO_ID
      ]
      const price = record?.[code]
      const updated = record?.last_updated_at

      if (typeof price !== "number" || !(price > 0) || typeof updated !== "number") {
        return undefined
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
      const record = body as { rate?: number; updated_at?: string }
      const time = Date.parse(record?.updated_at ?? "")

      if (typeof record?.rate !== "number" || !(record.rate > 0) || !Number.isFinite(time)) {
        return undefined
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
    const record = body as { rate?: number; time?: number; currency?: string }

    if (
      typeof record?.rate !== "number" ||
      !(record.rate > 0) ||
      typeof record.time !== "number" ||
      String(record.currency ?? "").toLowerCase() !== code
    ) {
      return undefined
    }

    // The time is in Unix seconds.
    return { price: record.rate, source: "whatsonchain", time: record.time * 1000 }
  }
}

function currenciesOf(name: PriceProviderName): string[] {
  return name === "coingecko"
    ? COINGECKO_CURRENCIES
    : name === "bananablocks"
      ? BANANABLOCKS_CURRENCIES
      : WHATSONCHAIN_CURRENCIES
}
