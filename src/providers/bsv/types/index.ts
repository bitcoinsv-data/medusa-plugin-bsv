export enum PaymentProviderKeys {
  BSV = "bsv",
}

/** The data services that can be listed in `chainProviders`. */
export type RestChainProviderName = "whatsonchain" | "bananablocks" | "bitails"
/**
 * Every operator the plugin can read the chain from. ElectrumR is set with
 * the `electrum` option and is never listed in `chainProviders`.
 */
export type ChainProviderName = RestChainProviderName | "electrumr"
export type PriceProviderName = "bananablocks" | "whatsonchain"

/**
 * Request limits of one data service. A merchant with a paid key can raise
 * the defaults to the plan's allowance.
 */
export interface ProviderLimits {
  /** Requests per second. */
  perSecond?: number
  /** Requests per minute. */
  perMinute?: number
  /** Requests per rolling 24 hours. */
  perDay?: number
}

export interface ChainProviderConfig {
  name: RestChainProviderName
  /** Key of the merchant's own account with the data service. */
  apiKey?: string
  /** Base URL of the data service. Only useful for testing against a stub. */
  baseUrl?: string
  limits?: ProviderLimits
}

export interface PriceProviderConfig {
  name: PriceProviderName
  apiKey?: string
  /** Base URL of the data service. Only useful for testing against a stub. */
  baseUrl?: string
}

export interface ElectrumOptions {
  /**
   * Secure WebSocket addresses of ElectrumR servers, in the order they are
   * tried.
   *
   * @defaultValue ["wss://sv2.satoshi.io:50004"]
   */
  servers?: string[]
  /**
   * Most addresses followed at once over the live line.
   *
   * @defaultValue 1000
   */
  maxSubscriptions?: number
}

/**
 * Options accepted by the BSV payment provider in `medusa-config.ts`.
 */
export interface BsvOptions {
  /**
   * Extended public key (xpub) of one wallet account that only this store
   * uses. Every payment gets its own address derived from it. It never leaves
   * the server and is never stored in a payment session.
   */
  xpub: string

  /**
   * Number of block confirmations an output needs before the payment is taken
   * as settled. Capture also needs two different data services to agree that
   * the payment is in the same block.
   *
   * @defaultValue 2
   */
  confirmations?: 1 | 2

  /**
   * How long the quoted BSV amount stays valid, in seconds. Clamped to
   * 300-1800 seconds.
   *
   * @defaultValue 600
   */
  priceLockSeconds?: number

  /**
   * Percent of the expected amount that may be missing and still count as
   * paid, from 0 to 100. `1` allows a 1 % shortfall. Same meaning as the
   * BTCPay Server `paymentTolerance` setting.
   *
   * @defaultValue 0
   */
  paymentTolerance?: number

  /**
   * Fraction of the expected amount that may be missing and still count as
   * paid. `0.01` allows a 1 % shortfall. Setting it together with
   * `paymentTolerance` is an error.
   *
   * @deprecated Use `paymentTolerance`, in percent. It is removed in 2.0.0.
   * @defaultValue 0
   */
  underpaymentTolerance?: number

  /**
   * Fraction of the expected amount that may be received in excess before the
   * payment is flagged as overpaid. With `0`, any excess is flagged.
   *
   * @defaultValue 0
   */
  overpaymentTolerance?: number

  /**
   * Chain data services, in the order they are tried. A name or an object
   * with a key, a base URL or limits.
   *
   * @defaultValue ["whatsonchain", "bananablocks", "bitails"]
   */
  chainProviders?: (RestChainProviderName | ChainProviderConfig)[]

  /**
   * The live line to an ElectrumR server over a secure WebSocket. In the
   * process that holds the live line, while its link is up, it is read first
   * when a payment is checked before capture, and it can be one of the two
   * services that must agree. `false` turns it off. Only `wss://` addresses
   * are accepted (`ws://` only on the loopback address, for tests).
   *
   * @defaultValue { servers: ["wss://sv2.satoshi.io:50004"], maxSubscriptions: 1000 }
   */
  electrum?: false | ElectrumOptions

  /**
   * Price sources, in the order they are tried.
   *
   * @defaultValue ["bananablocks", "whatsonchain"]
   */
  priceProviders?: (PriceProviderName | PriceProviderConfig)[]

  /**
   * Days an address with nothing in progress keeps being checked, at a slow
   * pace, so a late payment is still recorded.
   *
   * @defaultValue 7
   */
  watchDays?: number
}

/**
 * State of one address handed out for a payment session.
 */
export enum BsvPaymentStatus {
  /** Address handed out, nothing counted yet. The amount can be re-quoted. */
  NEW = 0,
  /** An output was seen, below the required confirmations. */
  IN_PROGRESS = 1,
  /** Every counted output reached the required confirmations. Frozen. */
  SETTLED = 2,
}

export interface BsvOutputRef {
  txid: string
  vout: number
  satoshis: number
  confirmations: number
}

export interface BsvPayment {
  /** The BSV address this payment goes to. */
  address: string
  /** Fiat this address was quoted for. */
  expected_fiat: number
  expected_satoshis: number
  /** Price of 1 BSV in the session's currency at the time of the quote. */
  bsv_price: number
  /** Epoch milliseconds at which the quoted amount stops being valid. */
  price_locked_until: number
  payment_status: BsvPaymentStatus
  confirmations: number
  paid_satoshis: number
  paid_fiat: number
  /** Transaction id of the first counted output, once one has been seen. */
  txid: string | null
  canceled?: boolean
  outputs?: BsvOutputRef[]
  late_outputs?: BsvOutputRef[]
  rejected_outputs?: BsvOutputRef[]
  /** True while a captured payment's transaction is no longer found on the chain. */
  invalid?: boolean
}

/**
 * Shape of the data mirrored on the payment session. It is rebuilt from the
 * plugin's tables on every provider call and never read back as truth.
 */
export interface BsvPaymentData extends Record<string, unknown> {
  session_id?: string
  fiat_amount: number
  currency_code: string
  payments: BsvPayment[]
  paid_fiat: number

  address: string
  amount_bsv: string
  payment_uri: string
  expected_fiat: number
  expected_satoshis: number
  bsv_price: number
  price_source?: string
  price_locked_until: number
  payment_status: BsvPaymentStatus
  confirmations: number
  required_confirmations: number
  paid_satoshis: number
  txid: string | null

  underpaid?: boolean
  overpaid?: boolean
  /** True when a captured payment's transaction is no longer found on the chain. */
  invalid?: boolean
  late_outputs?: BsvOutputRef[]
  rejected_outputs?: BsvOutputRef[]
  credits?: string[]

  captured_at?: number | null
  canceled_at?: number | null
}
