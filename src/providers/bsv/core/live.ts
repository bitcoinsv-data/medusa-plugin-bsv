import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

import { sharedStore } from "./runtime"
import { PaymentListener } from "./listener"
import { checkerFor, Logger, ProviderSetup, setLiveLink, withCheckLease } from "./provider-run"
import { electrumFor } from "./settings"
import { parseXpub } from "../utils/xpub"

const listeners = new Map<string, PaymentListener>()

/**
 * Makes sure this process holds the live line of the provider when the lease
 * is free, and keeps it. Called at the start of every job run. Does nothing
 * when the `electrum` option is false.
 */
export async function ensureListener(
  container: MedusaContainer,
  provider: ProviderSetup
): Promise<void> {
  const electrum = electrumFor(provider.options)

  if (electrum === false) {
    return
  }

  let listener = listeners.get(provider.hookName)

  if (!listener) {
    const logger = container.resolve<Logger>(ContainerRegistrationKeys.LOGGER)
    const store = sharedStore()

    listener = new PaymentListener({
      provider: provider.hookName,
      xpubId: parseXpub(provider.options.xpub).id,
      servers: electrum.servers,
      maxSubscriptions: electrum.maxSubscriptions,
      store,
      logger,
      onLink: (client) => setLiveLink(provider.hookName, client),
      // The targeted check: the same checker, on the rows the notice named,
      // under the same lease as the sweep.
      check: async (addresses, tip) => {
        await withCheckLease(store, async () => {
          const { checker, reader } = checkerFor(container, provider, store, logger)

          reader.beginRun()
          await checker.run({ only: addresses, tip })
        })
      },
    })
    listeners.set(provider.hookName, listener)
  }

  await listener.ensure()
}

/** Stops every live line of this process. For tests and a clean shutdown. */
export async function stopListeners(): Promise<void> {
  await Promise.all([...listeners.values()].map((listener) => listener.stop()))
  listeners.clear()
}
