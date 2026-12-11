import { Module } from "@medusajs/framework/utils"

import BsvPaymentModuleService from "./service"

export const BSV_PAYMENT_MODULE = "bsv_payment"

export default Module(BSV_PAYMENT_MODULE, {
  service: BsvPaymentModuleService,
})
