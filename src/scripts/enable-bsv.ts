import { ExecArgs } from "@medusajs/framework/types"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { updateRegionsWorkflow } from "@medusajs/medusa/core-flows"

/**
 * Offers BSV in every region, as ticking it under each region's payment
 * providers in the admin does. Safe to run again. An argument names the
 * provider's id from medusa-config when it is not "bsv".
 *
 *   npx medusa exec "$(node -p "require.resolve('@bitcoinsv-data/medusa-plugin-bsv/scripts/enable-bsv')")"
 */
export default async function enableBsv({ container, args = [] }: ExecArgs) {
  const providerId = `pp_bsv_${args[0] ?? "bsv"}`
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)

  const { data: providers } = await query.graph({
    entity: "payment_provider",
    fields: ["id"],
    filters: { id: providerId },
  })

  if (providers.length === 0) {
    throw new Error(
      `Medusa has no payment provider ${providerId}. Add @bitcoinsv-data/medusa-plugin-bsv/providers/bsv with id "${args[0] ?? "bsv"}" to the payment module's providers in medusa-config, restart Medusa, and run this again.`
    )
  }

  const { data: regions } = await query.graph({
    entity: "region",
    fields: ["id", "name", "payment_providers.id"],
  })

  if (regions.length === 0) {
    logger.warn("This store has no regions yet. Create one, then run this again.")
    return
  }

  for (const region of regions) {
    const current = ((region.payment_providers ?? []) as { id?: string }[])
      .map((provider) => provider.id)
      .filter((id): id is string => typeof id === "string")

    if (current.includes(providerId)) {
      logger.info(`Region ${region.name} already offers ${providerId}.`)
      continue
    }

    await updateRegionsWorkflow(container).run({
      input: {
        selector: { id: region.id },
        update: { payment_providers: [...current, providerId] },
      },
    })
    logger.info(`Region ${region.name} now offers ${providerId}.`)
  }
}
