import { MedusaContainer } from "@medusajs/framework/types"
import { Modules } from "@medusajs/framework/utils"
import { randomUUID } from "crypto"

import { BsvStore } from "../../../modules/bsv-payment/store"
import { BSV_PAYMENT_EVENT } from "../../../subscribers/bsv-payment-observed"
import { BsvOptions } from "../types"
import { ElectrumClient } from "../utils/chain/electrum-client"
import { ChainReader } from "../utils/chain/reader"
import { RateClient } from "../utils/rates"
import { parseXpub } from "../utils/xpub"
import { PaymentChecker } from "./checker"
import { electrumFor, networkFor, settingsFor } from "./settings"

/** The lease outlives a run by a margin; a run that dies frees it by expiring. */
export const CHECK_LEASE_MS = 60_000
/** A check of a few rows waits this long between tries for the lease... */
const LEASE_RETRY_MS = 500
/** ... and gives up after this long: the next sweep reads the rows. */
const LEASE_WAIT_MS = 10_000

export interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  debug?(message: string): void
}

/** One provider as the job and the live line see it. */
export interface ProviderSetup {
  /** `bsv_<id>`, the name Medusa gives the provider in webhook events. */
  hookName: string
  options: BsvOptions
}

/** The links the live lines hold, by provider, so reads in this process can use them. */
const links = new Map<string, ElectrumClient>()

export function setLiveLink(hookName: string, client: ElectrumClient | undefined): void {
  if (client) {
    links.set(hookName, client)
  } else {
    links.delete(hookName)
  }
}

const shared = new Map<string, { reader: ChainReader; rates: RateClient }>()

/** The reader and the rate client of a provider, built once per process. */
export function sharedParts(provider: ProviderSetup, store: BsvStore, logger: Logger) {
  let parts = shared.get(provider.hookName)

  if (!parts) {
    parts = {
      reader: new ChainReader({
        providers: provider.options.chainProviders,
        network: networkFor(provider.options),
        electrum: electrumFor(provider.options),
        electrumShared: () => links.get(provider.hookName),
        store,
        logger,
      }),
      rates: new RateClient({
        providers: provider.options.priceProviders,
        store,
        logger,
      }),
    }
    shared.set(provider.hookName, parts)
  }

  return parts
}

/** The checker of a provider, announcing through Medusa's event bus like the job does. */
export function checkerFor(
  container: MedusaContainer,
  provider: ProviderSetup,
  store: BsvStore,
  logger: Logger
): { checker: PaymentChecker; reader: ChainReader } {
  const parts = sharedParts(provider, store, logger)
  const xpub = parseXpub(provider.options.xpub)
  const eventBus = container.resolve(Modules.EVENT_BUS) as {
    emit(
      message: { name: string; data: unknown },
      options?: Record<string, unknown>
    ): Promise<void>
  }
  const paymentOptions =
    (container.resolve(Modules.PAYMENT) as unknown as {
      options?: { webhook_delay?: number; webhook_retries?: number }
    }).options ?? {}

  return {
    reader: parts.reader,
    checker: new PaymentChecker({
      provider: provider.hookName,
      xpubId: xpub.id,
      store,
      reader: parts.reader,
      settings: settingsFor(provider.options),
      logger,
      // Delayed like Medusa's own webhook endpoint, to avoid racing the
      // request that created the payment session.
      emit: (name, address) =>
        eventBus.emit(
          {
            name: BSV_PAYMENT_EVENT,
            data: {
              provider: name,
              payload: { data: { address }, rawData: "", headers: {} },
            },
          },
          {
            delay: paymentOptions.webhook_delay || 5000,
            attempts: paymentOptions.webhook_retries || 3,
          }
        ),
    }),
  }
}

/**
 * Runs `work` under the check lease, the one the sweep uses, trying again
 * every half second for up to ten seconds. False when the lease did not come
 * free: the rows are left to the next sweep.
 */
export async function withCheckLease(
  store: BsvStore,
  work: () => Promise<void>,
  options: { retryMs?: number; waitMs?: number; sleep?: (ms: number) => Promise<void> } = {}
): Promise<boolean> {
  const holder = randomUUID()
  const retryMs = options.retryMs ?? LEASE_RETRY_MS
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)))
  const deadline = Date.now() + (options.waitMs ?? LEASE_WAIT_MS)

  while (!(await store.acquireLease(holder, CHECK_LEASE_MS, Date.now()))) {
    if (Date.now() + retryMs > deadline) {
      return false
    }

    await sleep(retryMs)
  }

  try {
    await work()
  } finally {
    await store.releaseLease(holder)
  }

  return true
}
