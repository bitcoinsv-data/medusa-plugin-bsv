import { MedusaService } from "@medusajs/framework/utils"

import {
  BsvPaymentAddress,
  BsvPaymentCounter,
  BsvPaymentOutput,
  BsvPaymentSkipped,
  BsvPaymentWindow,
} from "./models"

/**
 * Owns the plugin's tables. The payment provider and the job reach the same
 * tables through the shared database connection (see `store.ts`), because
 * modules are isolated from each other.
 */
class BsvPaymentModuleService extends MedusaService({
  BsvPaymentAddress,
  BsvPaymentCounter,
  BsvPaymentOutput,
  BsvPaymentSkipped,
  BsvPaymentWindow,
}) {}

export default BsvPaymentModuleService
