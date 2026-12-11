import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { randomUUID } from "crypto"

import { BsvStore } from "../modules/bsv-payment/store"
import { networkOf } from "../providers/bsv/core/admin-view"
import { deliverPendingAlerts } from "../providers/bsv/core/alerts"
import { ensureListener } from "../providers/bsv/core/live"
import { CHECK_LEASE_MS, checkerFor } from "../providers/bsv/core/provider-run"
import { bindContainer, sharedStore } from "../providers/bsv/core/runtime"
import {
  BsvProviderConfig,
  bsvProviders,
  electrumFor,
  networkFor,
} from "../providers/bsv/core/settings"
import { BsvNetwork, parseXpub } from "../providers/bsv/utils/xpub"

/** Window rows older than this are removed. */
const KEEP_WINDOWS_MS = 2 * 24 * 60 * 60 * 1000

export { BsvProviderConfig, bsvProviders }

interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

interface PaymentModule {
  listPaymentProviders?(filters?: Record<string, unknown>): Promise<{ id: string }[]>
  listPaymentSessions?(
    filters: Record<string, unknown>,
    config?: Record<string, unknown>
  ): Promise<{ id: string; provider_id?: string }[]>
}

/** Lines this process has written once already. */
const said = new Set<string>()

function once(logger: Logger, level: "info" | "warn", message: string): void {
  if (!said.has(message)) {
    said.add(message)
    logger[level](message)
  }
}

/** The earlier keys each provider reads, worked out once per process, store and configuration. */
const assigned = new WeakMap<BsvStore, Map<string, Promise<Map<string, string[]>>>>()

/**
 * Reads the chain for every due address of every BSV provider and tells
 * Medusa what changed. Medusa's own scheduler runs it every 15 seconds; the
 * lease keeps two processes from running it at once. Before it takes the
 * lease it makes sure the live line (when on) is held by some process.
 */
export default async function bsvCheckPayments(container: MedusaContainer) {
  bindContainer(container)

  const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER)
  const providers = bsvProviders(container)

  await warnSetup(container, providers, logger)

  if (!providers.length) {
    return
  }

  // The network of each provider whose key can be read. A provider whose key
  // cannot be read is skipped everywhere but its own check, which logs the
  // reason: one provider that fails stops no other.
  const networks = new Map<string, BsvNetwork>()

  for (const provider of providers) {
    let network: BsvNetwork

    try {
      network = networkFor(provider.options)
    } catch {
      continue
    }

    networks.set(provider.hookName, network)

    // Logs the network once, at start.
    once(logger, "info", `pp_${provider.hookName} Network: ${network === "test" ? "Testnet" : "Mainnet"}`)
  }

  const store = sharedStore()
  const holder = randomUUID()

  for (const provider of providers) {
    if (!networks.has(provider.hookName)) {
      continue
    }

    const electrum = electrumFor(provider.options)

    if (electrum === false) {
      continue
    }

    try {
      await ensureListener(container, provider)
    } catch (error) {
      // The live line only speeds things up: a failure never stops the check.
      logger.warn(
        `Error while connecting to WebSocket of ElectrumR (${electrum.servers.join(", ")}): ${(error as Error).message}`
      )
    }
  }

  if (!(await store.acquireLease(holder, CHECK_LEASE_MS, Date.now()))) {
    return
  }

  try {
    let retired = new Map<string, string[]>()

    try {
      retired = await retiredKeys(container, store, providers, networks)
    } catch (error) {
      logger.error(`The BSV payment check failed: ${(error as Error).message}`)
    }

    for (const provider of providers) {
      try {
        const { checker, reader } = checkerFor(
          container,
          provider,
          store,
          logger,
          retired.get(provider.hookName) ?? []
        )

        reader.beginRun()
        await checker.run()
      } catch (error) {
        // One provider that fails stops no other.
        logger.error(`The BSV payment check failed: ${(error as Error).message}`)
      }
    }

    // Alerts that could not be sent are sent again.
    await deliverPendingAlerts(store, container, logger)
    await store.purgeWindows(Date.now() - KEEP_WINDOWS_MS)
  } finally {
    await store.releaseLease(holder)
  }
}

/**
 * Says once when the setup leaves payments unchecked: a `pp_bsv_*` provider
 * Medusa lists has no options here, or no BSV provider is configured at all.
 */
async function warnSetup(
  container: MedusaContainer,
  providers: BsvProviderConfig[],
  logger: Logger
): Promise<void> {
  let listed: string[] = []

  try {
    const payment = container.resolve(Modules.PAYMENT) as PaymentModule

    // Medusa keeps a provider taken out of the configuration, disabled.
    listed = ((await payment.listPaymentProviders?.({ is_enabled: true })) ?? [])
      .map((provider) => provider.id)
      .filter((id) => typeof id === "string" && id.startsWith("pp_bsv_"))
  } catch {
    // The payment module could not be asked: nothing to compare with.
  }

  const known = new Set(providers.map((provider) => `pp_${provider.hookName}`))

  for (const id of listed) {
    if (!known.has(id)) {
      once(
        logger,
        "warn",
        `Options of payment provider ${id} are missing in BSV plugin. Payments will not be checked, leaving them pending after successful payments.`
      )
    }
  }

  if (!providers.length && !listed.length) {
    once(logger, "warn", "BSV could not start: Plugin not configured yet.")
  }
}

/**
 * The earlier keys each provider reads. Each provider's current key is
 * recorded as its own in the window row `issuer:<key>`. A key no provider
 * uses any more stays with the provider recorded for it. A key retired before
 * that record existed goes to the provider of one of its payment sessions.
 * A key is only read on its own network: when that provider is gone or now
 * runs on the other network, the key goes to the first provider on its
 * network, and is not read when no provider runs there.
 */
function retiredKeys(
  container: MedusaContainer,
  store: BsvStore,
  providers: BsvProviderConfig[],
  networks: Map<string, BsvNetwork>,
): Promise<Map<string, string[]>> {
  const current = new Map<string, BsvProviderConfig>()

  for (const provider of providers) {
    try {
      current.set(parseXpub(provider.options.xpub).id, provider)
    } catch {
      // A key that cannot be read is reported by that provider's check.
    }
  }

  const signature = [...current].map(([id, provider]) => `${provider.hookName}=${id}`).join(",")
  let byStore = assigned.get(store)

  if (!byStore) {
    byStore = new Map()
    assigned.set(store, byStore)
  }

  let result = byStore.get(signature)

  if (!result) {
    result = assign(container, store, providers, networks, current)
    // A failure is tried again at the next run.
    result.catch(() => byStore!.delete(signature))
    byStore.set(signature, result)
  }

  return result
}

async function assign(
  container: MedusaContainer,
  store: BsvStore,
  providers: BsvProviderConfig[],
  networks: Map<string, BsvNetwork>,
  current: Map<string, BsvProviderConfig>,
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>()

  for (const [id, provider] of current) {
    await store.setWindow(`issuer:${id}`, { value: provider.hookName })
  }

  for (const id of await store.xpubIds()) {
    if (current.has(id)) {
      continue
    }

    const sample = await store.anyKeyOf(id)

    if (!sample) {
      continue
    }

    // A key is read only on its own network, by the provider that issued it.
    const network = networkOf(sample.address)
    const onNetwork = (hookName: string | undefined) =>
      providers.find(
        (provider) => provider.hookName === hookName && networks.get(provider.hookName) === network
      )
    const recorded = (await store.getWindow(`issuer:${id}`))?.value ?? undefined
    let issuer = onNetwork(recorded)

    if (!issuer && !recorded) {
      const fromSession = await sessionProvider(container, sample.idempotency_key)

      issuer = onNetwork(fromSession)
    }

    // A payment is credited by its address alone, with no log line, so the
    // key goes to the first provider on its network.
    issuer ??= providers.find((provider) => networks.get(provider.hookName) === network)

    if (!issuer) {
      continue
    }

    if (issuer.hookName !== recorded) {
      await store.setWindow(`issuer:${id}`, { value: issuer.hookName })
    }

    result.set(issuer.hookName, [...(result.get(issuer.hookName) ?? []), id])
  }

  return result
}

/** The provider (`bsv_<id>`) of a payment session, deleted or not. */
async function sessionProvider(
  container: MedusaContainer,
  sessionId: string | null
): Promise<string | undefined> {
  if (!sessionId) {
    return undefined
  }

  try {
    const payment = container.resolve(Modules.PAYMENT) as PaymentModule
    const [session] =
      (await payment.listPaymentSessions?.({ id: sessionId }, { withDeleted: true })) ?? []
    const providerId = session?.provider_id

    return providerId?.startsWith("pp_bsv_") ? providerId.slice("pp_".length) : undefined
  } catch {
    return undefined
  }
}

export const config = {
  name: "bsv-check-payments",
  schedule: {
    interval: 15000,
  },
}
