import { Modules } from "@medusajs/framework/utils"

import bsvPaymentAttentionHandler, { config } from "../bsv-payment-attention"

const run = (notifications: { createNotifications: jest.Mock }) =>
  bsvPaymentAttentionHandler({
    event: {
      name: "bsv.payment.attention",
      data: { kind: "late_payment", message: "BSV payment session payses_1: Paid late, 0.01000000 BSV (txid txL)." },
    },
    container: { resolve: (key: string) => (key === Modules.NOTIFICATION ? notifications : undefined) },
  } as never)

describe("bsvPaymentAttentionHandler", () => {
  it("listens to the alert event", () => {
    expect(config.event).toBe("bsv.payment.attention")
  })

  it("shows each alert in the notifications of Medusa Admin", async () => {
    const notifications = { createNotifications: jest.fn(async () => []) }

    await run(notifications)

    expect(notifications.createNotifications).toHaveBeenCalledTimes(1)
    expect(notifications.createNotifications).toHaveBeenCalledWith({
      to: "",
      channel: "feed",
      template: "admin-ui",
      data: {
        title: "BSV payment",
        description: "BSV payment session payses_1: Paid late, 0.01000000 BSV (txid txL).",
      },
    })
  })

  it("leaves an error to Medusa's event bus", async () => {
    const notifications = {
      createNotifications: jest.fn(async () => {
        throw new Error("Could not find a notification provider for channel: feed")
      }),
    }

    await expect(run(notifications)).rejects.toThrow("Could not find a notification provider for channel: feed")
  })
})
