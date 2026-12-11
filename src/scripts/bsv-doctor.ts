import { ExecArgs, MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { BsvStore } from "../modules/bsv-payment/store"
import { bindContainer, sharedStore } from "../providers/bsv/core/runtime"
import {
  bsvProviders,
  electrumFor,
  networkFor,
  priceLimits,
  validateOptions,
} from "../providers/bsv/core/settings"
import { BsvOptions } from "../providers/bsv/types"
import { BitailsClient } from "../providers/bsv/utils/chain/bitails-client"
import { ElectrumService } from "../providers/bsv/utils/chain/electrum-service"
import { ServiceGuard } from "../providers/bsv/utils/chain/guard"
import {
  DEFAULT_BASE_URLS,
  normalizeProviders,
  TEST_BASE_URLS,
} from "../providers/bsv/utils/chain/reader"
import { WocClient } from "../providers/bsv/utils/chain/woc-client"
import { RateClient } from "../providers/bsv/utils/rates"
import { deriveAddress, parseXpub } from "../providers/bsv/utils/xpub"

const TIMEOUT_MS = 10_000

export interface DoctorDeps {
  container: MedusaContainer
  /** Writes one line of the report. */
  print: (line: string) => void
  fetch?: typeof fetch
  /** The plugin's store; by default the one on Medusa's database connection. */
  store?: () => BsvStore
}

/**
 * Checks the BSV setup: one line per check, a
 * key is never printed, and the command exits nonzero when a check fails.
 *
 *   npx medusa exec "$(node -p "require.resolve('@bitcoinsv-data/medusa-plugin-bsv/scripts/bsv-doctor')")"
 */
export default async function bsvDoctor({ container }: ExecArgs) {
  bindContainer(container)

  await runDoctor({ container, print: (line) => process.stdout.write(`${line}\n`) })
}

/** Runs every check in order and prints the closing line. True when every check passed. */
export async function runDoctor(deps: DoctorDeps): Promise<boolean> {
  const { container } = deps
  const fetchImpl = deps.fetch ?? fetch
  const providers = bsvProviders(container)
  const secrets = providers.flatMap((provider) => secretsOf(provider.options))
  const redact = (text: string) =>
    secrets.reduce((line, secret) => line.split(secret).join("[redacted]"), text)
  let ok = true

  const check = async (name: string, probe: () => Promise<string> | string) => {
    try {
      deps.print(redact(`${name}: ${await probe()}`))
    } catch (error) {
      ok = false
      deps.print(redact(`${name}: FAILED - ${error instanceof Error ? error.message : String(error)}`))
    }
  }

  for (const provider of providers) {
    await check("xpub", () => {
      parseXpub(provider.options.xpub)

      return "present-redacted"
    })
  }

  let store: BsvStore | undefined

  await check("database", async () => {
    const found = (deps.store ?? sharedStore)()

    await found.peekNextIndex("doctor")
    await found.listAddresses(["doctor"])
    await found.listOutputs(["doctor"])
    await found.getWindow("doctor")
    store = found

    return "reachable"
  })

  if (!providers.length) {
    for (const id of await listedIds(container)) {
      await check(`provider ${id}`, () => {
        throw new Error("Plugin not configured yet")
      })
    }
  }

  const regions = await currencies(container)

  for (const provider of providers) {
    const options = provider.options

    await check(`provider pp_${provider.hookName}`, () => {
      validateOptions(options)

      return "present"
    })
    await check("network", () => (networkFor(options) === "test" ? "Testnet" : "Mainnet"))
    await check("address 0/0", () => deriveAddress(parseXpub(options.xpub), 0).address)

    let network: ReturnType<typeof networkFor>

    try {
      network = networkFor(options)
    } catch {
      // The network line above has failed with the reason: the services cannot be checked without it.
      continue
    }
    // When the database check failed, each check below fails with its reason.
    const storeFor = (): BsvStore => {
      try {
        return store ?? (deps.store ?? sharedStore)()
      } catch (error) {
        return failing((error as Error).message)
      }
    }
    const guardDeps = () => ({
      store: storeFor(),
      now: Date.now,
      sleep: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
    })

    for (const config of normalizeProviders(options.chainProviders)) {
      await check(`chain service ${config.name}`, async () => {
        const guard = new ServiceGuard(config.name, config.limits, guardDeps())
        const clientOptions = {
          baseUrl: (config.baseUrl ?? (network === "test" ? TEST_BASE_URLS : DEFAULT_BASE_URLS)[config.name]).replace(/\/+$/, ""),
          apiKey: config.apiKey,
          fetch: fetchImpl,
          hooks: guard.hooks(),
          timeoutMs: TIMEOUT_MS,
        }
        const client =
          config.name === "bitails"
            ? new BitailsClient(clientOptions)
            : new WocClient(config.name, clientOptions, new Map(), network)

        await client.tip()

        return "reachable"
      })
    }

    const rates = new RateClient({
      providers: options.priceProviders,
      store: storeFor(),
      fetch: fetchImpl,
      limits: priceLimits(options),
    })

    for (const code of regions) {
      for (const result of await rates.probe(code)) {
        await check(`price source ${result.name} (${code.toUpperCase()})`, () => {
          if (result.problem) {
            throw new Error(result.problem)
          }

          return "reachable"
        })
      }
    }

    const electrum = electrumFor(options)

    if (electrum) {
      await check("electrum", async () => {
        const service = new ElectrumService({
          servers: electrum.servers,
          hooks: new ServiceGuard("electrumr", undefined, guardDeps()).hooks(),
        })

        try {
          await service.tip()
        } finally {
          service.close()
        }

        return "reachable"
      })
    }
  }

  if (!ok) {
    process.exitCode = 1
  }

  deps.print(ok ? "BSV is ready." : "BSV is not ready: fix each FAILED line above.")

  return ok
}

/** A store whose every call fails with the reason the plugin's tables cannot be used. */
function failing(reason: string): BsvStore {
  return new Proxy({} as BsvStore, {
    get: () => () => Promise.reject(new Error(reason)),
  })
}

/** The keys and service keys of a provider's options, which are never printed. */
function secretsOf(options: BsvOptions): string[] {
  const keys = [options.xpub]

  for (const item of [...(options.chainProviders ?? []), ...(options.priceProviders ?? [])]) {
    if (typeof item !== "string" && item.apiKey) {
      keys.push(item.apiKey)
    }
  }

  return keys.filter((key): key is string => typeof key === "string" && key.length > 0)
}

/** The `pp_bsv_*` providers Medusa lists, or the default one when it lists none. */
async function listedIds(container: MedusaContainer): Promise<string[]> {
  try {
    const payment = container.resolve(Modules.PAYMENT) as {
      listPaymentProviders(filters?: { is_enabled?: boolean }): Promise<{ id: string }[]>
    }
    // Medusa keeps a provider taken out of the configuration, disabled.
    const ids = (await payment.listPaymentProviders({ is_enabled: true }))
      .map((provider) => provider.id)
      .filter((id) => id.startsWith("pp_bsv_"))

    return ids.length ? ids : ["pp_bsv_bsv"]
  } catch {
    return ["pp_bsv_bsv"]
  }
}

/** The currencies of the store's regions, each once. */
async function currencies(container: MedusaContainer): Promise<string[]> {
  try {
    const query = container.resolve(ContainerRegistrationKeys.QUERY)
    const { data } = await query.graph({ entity: "region", fields: ["currency_code"] })

    return [
      ...new Set(
        (data as { currency_code?: string }[])
          .map((region) => region.currency_code?.toLowerCase())
          .filter((code): code is string => Boolean(code))
      ),
    ]
  } catch {
    return []
  }
}
