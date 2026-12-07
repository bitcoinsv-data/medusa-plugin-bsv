import { MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { randomUUID } from "crypto"

import { ensureListener } from "../providers/bsv/core/live"
import { CHECK_LEASE_MS, checkerFor } from "../providers/bsv/core/provider-run"
import { bindContainer, sharedStore } from "../providers/bsv/core/runtime"
import { BsvProviderConfig, bsvProviders, electrumFor } from "../providers/bsv/core/settings"

/** Window rows older than this are removed. */
const KEEP_WINDOWS_MS = 2 * 24 * 60 * 60 * 1000

export { BsvProviderConfig, bsvProviders }

interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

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

  if (!providers.length) {
    return
  }

  const store = sharedStore()
  const holder = randomUUID()

  for (const provider of providers) {
    if (electrumFor(provider.options) === false) {
      continue
    }

    try {
      await ensureListener(container, provider)
    } catch (error) {
      // The live line only speeds things up: a failure never stops the check.
      logger.warn(`Live payment detection could not start: ${(error as Error).message}`)
    }
  }

  if (!(await store.acquireLease(holder, CHECK_LEASE_MS, Date.now()))) {
    return
  }

  try {
    for (const provider of providers) {
      try {
        const { checker, reader } = checkerFor(container, provider, store, logger)

        reader.beginRun()
        await checker.run()
      } catch (error) {
        // One provider that fails stops no other.
        logger.error(`The BSV payment check failed: ${(error as Error).message}`)
      }
    }

    await store.purgeWindows(Date.now() - KEEP_WINDOWS_MS)
  } finally {
    await store.releaseLease(holder)
  }
}

export const config = {
  name: "bsv-check-payments",
  schedule: {
    interval: 15000,
  },
}
