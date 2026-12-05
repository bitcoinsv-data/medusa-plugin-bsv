import { MedusaError } from "@medusajs/framework/utils"

import { BsvOptions, PriceProviderName, RestChainProviderName } from "../types"
import { electrumUrlProblem } from "../utils/chain/electrum-client"
import { parseXpub, XpubError } from "../utils/xpub"

export const DEFAULT_CONFIRMATIONS = 2
const DEFAULT_PRICE_LOCK_SECONDS = 600
const MIN_PRICE_LOCK_SECONDS = 300
const MAX_PRICE_LOCK_SECONDS = 1800
const DEFAULT_UNDERPAYMENT_TOLERANCE = 0
const DEFAULT_OVERPAYMENT_TOLERANCE = 0.05
const DEFAULT_WATCH_DAYS = 7
export const DEFAULT_ELECTRUM_SERVERS = ["wss://sv2.satoshi.io:50004"]
export const DEFAULT_MAX_SUBSCRIPTIONS = 1000

const CHAIN_NAMES: RestChainProviderName[] = ["whatsonchain", "bananablocks", "bitails"]
const PRICE_NAMES: PriceProviderName[] = ["bananablocks", "whatsonchain"]

export interface Settings {
  confirmations: number
  priceLockSeconds: number
  underpaymentTolerance: number
  overpaymentTolerance: number
  watchDays: number
}

export function settingsFor(options: BsvOptions): Settings {
  const configured = options.priceLockSeconds ?? DEFAULT_PRICE_LOCK_SECONDS

  return {
    confirmations: options.confirmations ?? DEFAULT_CONFIRMATIONS,
    priceLockSeconds: Math.min(
      MAX_PRICE_LOCK_SECONDS,
      Math.max(MIN_PRICE_LOCK_SECONDS, configured)
    ),
    underpaymentTolerance:
      options.underpaymentTolerance ?? DEFAULT_UNDERPAYMENT_TOLERANCE,
    overpaymentTolerance:
      options.overpaymentTolerance ?? DEFAULT_OVERPAYMENT_TOLERANCE,
    watchDays: options.watchDays ?? DEFAULT_WATCH_DAYS,
  }
}

/** The ElectrumR live line as configured: off, or the servers and the most addresses followed. */
export type ElectrumSettings = false | { servers: string[]; maxSubscriptions: number }

export function electrumFor(options: BsvOptions): ElectrumSettings {
  if (options.electrum === false) {
    return false
  }

  return {
    servers: options.electrum?.servers ?? [...DEFAULT_ELECTRUM_SERVERS],
    maxSubscriptions: options.electrum?.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS,
  }
}

function invalid(message: string): never {
  throw new MedusaError(MedusaError.Types.INVALID_DATA, message)
}

function validateServices(
  label: string,
  list: unknown,
  names: string[]
): void {
  if (list === undefined) {
    return
  }

  if (!Array.isArray(list) || !list.length) {
    invalid(`The BSV provider's ${label} option needs at least one entry`)
  }

  for (const item of list as unknown[]) {
    const entry = typeof item === "string" ? { name: item } : (item as Record<string, unknown>)
    const name = entry?.name as string

    if (name === "electrumr") {
      invalid(
        `ElectrumR is set with the electrum option, not in the BSV provider's ${label} option`
      )
    }

    if (!names.includes(name)) {
      invalid(
        `The BSV provider's ${label} option names an unknown service. Use ${names.join(", ")}`
      )
    }

    for (const key of ["apiKey", "baseUrl"]) {
      if (entry[key] !== undefined && typeof entry[key] !== "string") {
        invalid(`The ${key} of a service in ${label} must be a string`)
      }
    }

    const limits = entry.limits as Record<string, unknown> | undefined

    for (const [key, value] of Object.entries(limits ?? {})) {
      if (typeof value !== "number" || !(value > 0)) {
        invalid(`The ${key} limit of a service in ${label} must be a positive number`)
      }
    }
  }
}

function validateElectrum(value: unknown): void {
  if (value === undefined || value === false) {
    return
  }

  if (!value || typeof value !== "object" || Array.isArray(value)) {
    invalid(
      "The BSV provider's electrum option must be false, or an object with servers and maxSubscriptions"
    )
  }

  const { servers, maxSubscriptions } = value as Record<string, unknown>

  if (servers !== undefined) {
    if (!Array.isArray(servers) || !servers.length) {
      invalid("The servers of the BSV provider's electrum option need at least one address")
    }

    for (const server of servers as unknown[]) {
      const problem = electrumUrlProblem(server)

      if (problem) {
        invalid(`A server address in the BSV provider's electrum option ${problem}`)
      }
    }
  }

  if (
    maxSubscriptions !== undefined &&
    (!Number.isInteger(maxSubscriptions) || (maxSubscriptions as number) < 1)
  ) {
    invalid("The maxSubscriptions of the BSV provider's electrum option must be a whole number of 1 or more")
  }
}

/** Throws a plain message for an option that cannot work. Never repeats the key. */
export function validateOptions(options: BsvOptions): void {
  if (!options || !options.xpub) {
    invalid(
      "An xpub is required in the BSV provider's options: the extended public key of a wallet account that only this store uses"
    )
  }

  try {
    parseXpub(options.xpub)
  } catch (error) {
    invalid(
      error instanceof XpubError
        ? error.message
        : "The xpub in the BSV provider's options is not valid"
    )
  }

  if (
    options.confirmations !== undefined &&
    ![1, 2].includes(options.confirmations)
  ) {
    invalid("The BSV provider's confirmations option must be 1 or 2")
  }

  for (const key of ["underpaymentTolerance", "overpaymentTolerance"] as const) {
    const value = options[key]

    if (value !== undefined && (typeof value !== "number" || value < 0 || value > 1)) {
      invalid(`The BSV provider's ${key} option must be a fraction between 0 and 1`)
    }
  }

  if (
    options.priceLockSeconds !== undefined &&
    (typeof options.priceLockSeconds !== "number" || !(options.priceLockSeconds > 0))
  ) {
    invalid("The BSV provider's priceLockSeconds option must be a positive number")
  }

  if (
    options.watchDays !== undefined &&
    (typeof options.watchDays !== "number" || !(options.watchDays > 0))
  ) {
    invalid("The BSV provider's watchDays option must be a positive number")
  }

  validateElectrum(options.electrum)
  validateServices("chainProviders", options.chainProviders, CHAIN_NAMES)

  if (options.chainProviders !== undefined) {
    const names = new Set(
      (options.chainProviders as unknown[]).map((item) =>
        typeof item === "string" ? item : (item as { name: string }).name
      )
    )

    if (names.size < 2) {
      invalid(
        "Capture needs two different data services: list at least two in chainProviders"
      )
    }
  }
  validateServices("priceProviders", options.priceProviders, PRICE_NAMES)
}
