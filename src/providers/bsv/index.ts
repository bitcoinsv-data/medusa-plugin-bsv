import { ModuleProvider, Modules } from "@medusajs/framework/utils"

import { BsvProviderService } from "./services"

const services = [BsvProviderService]

export default ModuleProvider(Modules.PAYMENT, {
  services,
})
