import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils"
import { createRequire } from "module"

import {
  BsvOptions,
  PaymentProviderKeys,
  PriceProviderName,
  ProviderLimits,
  RestChainProviderName,
} from "../types"
import { electrumUrlProblem } from "../utils/chain/electrum-client"
import { BsvNetwork, parseXpub, XpubError } from "../utils/xpub"

export const DEFAULT_CONFIRMATIONS = 2
const DEFAULT_PRICE_LOCK_SECONDS = 600
const MIN_PRICE_LOCK_SECONDS = 300
const MAX_PRICE_LOCK_SECONDS = 1800
const DEFAULT_UNDERPAYMENT_TOLERANCE = 0
const DEFAULT_OVERPAYMENT_TOLERANCE = 0.05
const DEFAULT_WATCH_DAYS = 7
/** From 1 minute to 14 days (1 to 20160 minutes). */
const MIN_WATCH_DAYS = 1 / 1440
const MAX_WATCH_DAYS = 14
/** The monitoring period: 1440 minutes by default, from 10 to 34560. */
const DEFAULT_MONITORING_MINUTES = 1440
const MIN_MONITORING_MINUTES = 10
const MAX_MONITORING_MINUTES = 34560
export const DEFAULT_ELECTRUM_SERVERS = ["wss://sv2.satoshi.io:50004"]
export const DEFAULT_MAX_SUBSCRIPTIONS = 1000

const CHAIN_NAMES: RestChainProviderName[] = ["whatsonchain", "bananablocks", "bitails"]
const PRICE_NAMES: PriceProviderName[] = ["coingecko", "bananablocks", "whatsonchain"]

export interface Settings {
  confirmations: number
  priceLockSeconds: number
  underpaymentTolerance: number
  overpaymentTolerance: number
  watchDays: number
  /** Minutes after the quote ran out before a full payment that has not confirmed is flagged. */
  monitoringMinutes: number
}

export function settingsFor(options: BsvOptions): Settings {
  const configured = options.priceLockSeconds ?? DEFAULT_PRICE_LOCK_SECONDS

  return {
    // 0 works as 1: a payment always needs at least 1 confirmation.
    confirmations: Math.max(1, options.confirmations ?? DEFAULT_CONFIRMATIONS),
    priceLockSeconds: Math.min(
      MAX_PRICE_LOCK_SECONDS,
      Math.max(MIN_PRICE_LOCK_SECONDS, configured)
    ),
    // paymentTolerance is a percent; the code works on the fraction. The
    // deprecated underpaymentTolerance is already a fraction.
    underpaymentTolerance:
      options.paymentTolerance !== undefined
        ? options.paymentTolerance / 100
        : (options.underpaymentTolerance ?? DEFAULT_UNDERPAYMENT_TOLERANCE),
    overpaymentTolerance:
      options.overpaymentTolerance ?? DEFAULT_OVERPAYMENT_TOLERANCE,
    watchDays: Math.min(
      MAX_WATCH_DAYS,
      Math.max(MIN_WATCH_DAYS, options.watchDays ?? DEFAULT_WATCH_DAYS)
    ),
    monitoringMinutes: Math.min(
      MAX_MONITORING_MINUTES,
      Math.max(MIN_MONITORING_MINUTES, options.monitoringExpiration ?? DEFAULT_MONITORING_MINUTES)
    ),
  }
}

/**
 * The limits of each service in `chainProviders`, by name. A service read for
 * prices too counts against this one limit.
 */
export function priceLimits(
  options: BsvOptions
): Partial<Record<PriceProviderName, ProviderLimits>> {
  const limits: Partial<Record<PriceProviderName, ProviderLimits>> = {}

  for (const item of options.chainProviders ?? []) {
    if (typeof item !== "string" && item.limits && item.name !== "bitails") {
      limits[item.name] = { ...limits[item.name], ...item.limits }
    }
  }

  return limits
}

/**
 * The warning logged once at start when the deprecated option is set, or
 * undefined. When both options are set, `paymentTolerance` wins.
 */
export function deprecationWarning(options: BsvOptions): string | undefined {
  return options.underpaymentTolerance === undefined
    ? undefined
    : "The `underpaymentTolerance` option is deprecated. Please use `paymentTolerance` instead."
}

/**
 * The warning logged once at load when a `priceProviders` entry carries
 * `limits`, or undefined. The key has no effect: a service read for prices
 * counts against the limits of its `chainProviders` entry. The setting cannot
 * work but is not fatal, so the start goes on.
 */
export function priceLimitsWarning(options: BsvOptions): string | undefined {
  const list = Array.isArray(options?.priceProviders) ? (options.priceProviders as unknown[]) : []
  const ignored = list.some(
    (item) => item !== null && typeof item === "object" && (item as { limits?: unknown }).limits !== undefined
  )

  return ignored
    ? "Option `limits` has no effect in priceProviders in BSV plugin. Set `limits` on the service's chainProviders entry."
    : undefined
}

/**
 * The network the key belongs to: a `tpub` is the test network, an `xpub` is
 * live. A key that cannot be read throws its error; no network is guessed.
 */
export function networkFor(options: BsvOptions): BsvNetwork {
  return parseXpub(options.xpub).network
}

/** The ElectrumR live line as configured: off, or the servers and the most addresses followed. */
export type ElectrumSettings = false | { servers: string[]; maxSubscriptions: number }

/**
 * The live line is off unless `electrum` is an object: `electrum: {}` turns it
 * on with the default server. On the test network it also needs `servers`,
 * because the default server is a live network one.
 */
export function electrumFor(options: BsvOptions): ElectrumSettings {
  const given = options.electrum

  if (!given || typeof given !== "object") {
    return false
  }

  if (given.servers === undefined && networkFor(options) === "test") {
    return false
  }

  return {
    servers: given.servers ?? [...DEFAULT_ELECTRUM_SERVERS],
    maxSubscriptions: given.maxSubscriptions ?? DEFAULT_MAX_SUBSCRIPTIONS,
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

    // Limits on a price source have no effect: see priceLimitsWarning.
    const limits =
      label === "chainProviders" ? (entry.limits as Record<string, unknown> | undefined) : undefined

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
    invalid("The maxSubscriptions of the BSV provider's electrum option must be a positive integer")
  }
}

/** Throws a plain message for an option that cannot work. Never repeats the key. */
export function validateOptions(options: BsvOptions): void {
  if (!options || !options.xpub) {
    invalid("An xpub is required in the BSV provider's options")
  }

  try {
    parseXpub(options.xpub)
  } catch (error) {
    invalid(
      error instanceof XpubError
        ? error.message
        : `Invalid wallet format: ${(error as Error).message}`
    )
  }

  if (
    options.confirmations !== undefined &&
    ![0, 1, 2].includes(options.confirmations)
  ) {
    invalid("The BSV provider's confirmations option must be 0, 1, or 2")
  }

  if (options.paymentTolerance !== undefined) {
    if (
      typeof options.paymentTolerance !== "number" ||
      !Number.isFinite(options.paymentTolerance) ||
      options.paymentTolerance < 0 ||
      options.paymentTolerance > 100
    ) {
      invalid("The BSV provider's paymentTolerance option must be a percent between 0 and 100")
    }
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

  if (
    options.monitoringExpiration !== undefined &&
    (typeof options.monitoringExpiration !== "number" || !(options.monitoringExpiration > 0))
  ) {
    invalid("The BSV provider's monitoringExpiration option must be a positive number")
  }

  validateElectrum(options.electrum)
  validateServices("chainProviders", options.chainProviders, CHAIN_NAMES)
  validateServices("priceProviders", options.priceProviders, PRICE_NAMES)
}

export interface BsvProviderConfig {
  /** `bsv_<id>`, the name Medusa gives the provider in webhook events. */
  hookName: string
  options: BsvOptions
}

/** A module's services, as Medusa's ModuleProvider exports them. */
function servicesOf(exported: unknown): unknown[] {
  const value = exported as { services?: unknown; default?: { services?: unknown } } | null
  const services = value?.services ?? value?.default?.services

  return Array.isArray(services) ? services : []
}

/** Loads a provider's `resolve` path from the project root, as Medusa does. */
function load(resolve: string): unknown {
  try {
    return createRequire(`${process.cwd()}/package.json`)(resolve)
  } catch {
    return undefined
  }
}

/**
 * Whether a payment module entry is this plugin's provider: its `resolve`
 * names the package, or its module exports a service whose identifier is
 * `bsv`, the name Medusa registers it under (`pp_bsv_<id>`).
 */
export function isBsvResolve(resolve: unknown): boolean {
  if (typeof resolve === "string" && resolve.includes("medusa-plugin-bsv")) {
    return true
  }

  const exported =
    typeof resolve === "string" ? load(resolve) : resolve && typeof resolve === "object" ? resolve : undefined

  return servicesOf(exported).some(
    (service) => (service as { identifier?: unknown } | null)?.identifier === PaymentProviderKeys.BSV
  )
}

/** The store's BSV providers: each entry of the payment module's `providers` that is this plugin's provider. */
export function bsvProviders(container: MedusaContainer): BsvProviderConfig[] {
  let config: { modules?: unknown } | undefined

  try {
    config = container.resolve<{ modules?: unknown }>(
      ContainerRegistrationKeys.CONFIG_MODULE
    )
  } catch {
    return []
  }

  const modules = config?.modules
  const entries = Array.isArray(modules)
    ? modules
    : Object.values((modules ?? {}) as Record<string, unknown>)
  const found: BsvProviderConfig[] = []

  for (const entry of entries) {
    const providers = (entry as { options?: { providers?: unknown } } | null)
      ?.options?.providers

    if (!Array.isArray(providers)) {
      continue
    }

    for (const provider of providers as {
      resolve?: unknown
      id?: unknown
      options?: BsvOptions
    }[]) {
      if (!provider?.options?.xpub || !isBsvResolve(provider.resolve)) {
        continue
      }

      const id = typeof provider.id === "string" && provider.id ? provider.id : "bsv"

      found.push({ hookName: `bsv_${id}`, options: provider.options })
    }
  }

  return found
}
