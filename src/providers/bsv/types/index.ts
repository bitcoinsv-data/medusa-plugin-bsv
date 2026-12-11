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
export type PriceProviderName = "coingecko" | "bananablocks" | "whatsonchain"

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
   * Extended public key of one wallet account that only this store uses, at
   * any depth. A `tpub...` key runs the shop on the BSV test network and an
   * `xpub...` key runs it live. Every payment gets its own address derived
   * from it. It never leaves the server and is never stored in a payment
   * session.
   */
  xpub: string

  /**
   * Confirmations needed before an order is paid. `1` takes about 10 min, `2`
   * about 20 min. A setting of `0` works as `1`.
   *
   * @defaultValue 2
   */
  confirmations?: 0 | 1 | 2

  /**
   * How long the quoted BSV amount stays valid, in seconds. Clamped to
   * 300-1800 seconds.
   *
   * @defaultValue 600
   */
  priceLockSeconds?: number

  /**
   * Percent of the expected amount that may be missing and still count as
   * paid, from 0 to 100. `1` allows a 1 % shortfall.
   *
   * @defaultValue 0
   */
  paymentTolerance?: number

  /**
   * Fraction of the expected amount that may be missing and still count as
   * paid. `0.01` allows a 1 % shortfall. When both are set,
   * `paymentTolerance` wins.
   *
   * @deprecated Use `paymentTolerance` instead.
   */
  underpaymentTolerance?: number

  /**
   * Fraction of the expected amount that may be received in excess before the
   * payment is flagged as overpaid. With `0`, any excess is flagged.
   *
   * @defaultValue 0.05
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
   * A live link to an ElectrumR server, so orders appear within seconds.
   * Off by default: `electrum: {}` turns it on with
   * `wss://sv2.satoshi.io:50004`. If you omit it, payments are found by the
   * 15 second job. Only `wss://` addresses are accepted (`ws://` only on the
   * loopback address, for tests). On the test network the link stays off
   * unless `servers` names a test network server.
   */
  electrum?: false | ElectrumOptions

  /**
   * Price sources, in the order they are tried.
   *
   * @defaultValue ["coingecko", "bananablocks"]
   */
  priceProviders?: (PriceProviderName | PriceProviderConfig)[]

  /**
   * How long an address keeps being read after its quote ran out, it settled
   * or it was canceled, so a late payment is still recorded. After that no
   * further payment will be accepted. An address with a payment being
   * confirmed is always read. From 1 minute (`1/1440`) to `14`; a value
   * outside this range works as the nearest one.
   *
   * @defaultValue 7
   */
  watchDays?: number

  /**
   * Payment invalid if transactions fail to confirm this many minutes after
   * the quote ran out. From `10` to `34560`; a value outside this range works
   * as the nearest one.
   *
   * @defaultValue 1440
   */
  monitoringExpiration?: number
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
}

/**
 * One address of a payment session as the order page in Admin sees it, with
 * the lists that are not part of the session data a storefront reads.
 */
export interface BsvAdminPayment extends BsvPayment {
  canceled: boolean
  /** True while a full payment has failed to confirm within the monitoring period. */
  failed_to_confirm: boolean
  /** Epoch milliseconds: the end of the quote plus the monitoring period. */
  monitoring_until: number
  /** `test` for an address of the BSV test network. */
  network: "main" | "test"
  /** The outputs counted towards this address. */
  outputs: BsvOutputRef[]
  /** Money that arrived on this address after it was canceled. */
  late: BsvOutputRef[]
  /** True when everything this canceled address received reaches its amount. */
  late_full: boolean
  /** Money on this settled address that was not applied to it. */
  extra: BsvOutputRef[]
}

/**
 * One BSV payment session of an order, as `GET /admin/bsv/orders/:id` returns
 * it.
 */
export interface BsvAdminSession {
  session_id: string
  fiat_amount: number
  currency_code: string
  paid_fiat: number
  /** What is still due, not rounded to the currency; negative when more was paid. */
  due_fiat: number
  required_confirmations: number
  underpaid: boolean
  overpaid: boolean
  /** True while a full payment of this session has failed to confirm within the monitoring period. */
  failed_to_confirm: boolean
  payments: BsvAdminPayment[]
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
  price_locked_until: number
  payment_status: BsvPaymentStatus
  confirmations: number
  required_confirmations: number
  paid_satoshis: number
  /** Satoshis counted on the active address, confirmed or not. */
  seen_satoshis: number
  txid: string | null

  underpaid?: boolean
  overpaid?: boolean
  /**
   * Always false: a captured payment is no longer read by transaction id.
   *
   * @deprecated No longer set. It will be removed in a later major version.
   */
  invalid?: boolean
  /** Set to `Powered by CoinGecko` when CoinGecko gave a price of this session. */
  credits?: string[]

  captured_at?: number | null
  canceled_at?: number | null
}
