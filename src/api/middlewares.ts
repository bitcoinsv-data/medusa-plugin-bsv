import { defineMiddlewares } from "@medusajs/framework/http"
import { PolicyOperation } from "@medusajs/framework/utils"

/** The BSV payments list needs Medusa's read access to payments. */
export default defineMiddlewares({
  routes: [
    {
      matcher: "/admin/bsv/payments",
      methods: ["GET"],
      policies: [{ resource: "payment", operation: PolicyOperation.read }],
    },
  ],
})
