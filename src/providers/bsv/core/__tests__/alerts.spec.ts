import { Modules } from "@medusajs/framework/utils"

import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { addressAt } from "./helpers"
import { deliverPendingAlerts, raiseAlert } from "../alerts"

const NOW = Date.UTC(2026, 11, 10, 12, 0, 0)
const A0 = addressAt(0)
const alert = {
  kind: "late_payment" as const,
  address: A0,
  satoshis: 1_000_000,
  txid: "txL",
  message: "BSV payment session payses_1: Paid late, 0.01000000 BSV (txid txL).",
}

function setup() {
  const store = new MemoryStore()
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const bus = { emit: jest.fn(async (_event: any) => undefined) }
  const notifications = { createNotifications: jest.fn(async (_data: any) => undefined) }
  /** What Medusa answers when it is asked for the order of a payment session. */
  const query = {
    graph: jest.fn(async ({ entity }: { entity: string }) => ({
      data: (
        {
          payment_session: [{ payment_collection_id: "paycol_1" }],
          cart_payment_collection: [{ cart_id: "cart_1" }],
          order_cart: [{ order_id: "order_1" }],
        } as Record<string, unknown[]>
      )[entity],
    })),
  }
  const app = {
    resolve: (key: string) =>
      ({ [Modules.EVENT_BUS]: bus, [Modules.NOTIFICATION]: notifications, query } as Record<string, unknown>)[key],
  } as never
  const stored = async () => JSON.parse((await store.getWindow(`alert:late_payment:${A0}:txL`))!.value!)

  return { store, logger, bus, notifications, query, app, stored }
}

describe("alert delivery", () => {
  it("keeps an alert pending when the event cannot be sent, and the job sends it 10 s later", async () => {
    const { store, logger, bus, app, stored } = setup()

    bus.emit.mockRejectedValueOnce(new Error("bus down"))
    await raiseAlert({ provider: "bsv_bsv", store, logger, app: () => app, now: () => NOW }, alert)

    expect(await stored()).toEqual(expect.objectContaining({ state: "pending", attempts: 1, next_at: NOW + 10_000 }))
    expect(logger.warn).toHaveBeenCalledWith("Could not send the bsv.payment.attention event: bus down")

    await deliverPendingAlerts(store, app, logger, NOW + 9_999)
    expect(bus.emit).toHaveBeenCalledTimes(1)

    await deliverPendingAlerts(store, app, logger, NOW + 10_000)
    expect(bus.emit).toHaveBeenCalledTimes(2)
    expect((await stored()).state).toBe("sent")
    expect(bus.emit).toHaveBeenLastCalledWith({
      name: "bsv.payment.attention",
      data: expect.objectContaining({ kind: "late_payment", txid: "txL", message: alert.message }),
    })
  })

  it("is sent once when the job runs while its first send is still going", async () => {
    const { store, logger, bus, app } = setup()
    let finish: () => void = () => undefined

    bus.emit.mockImplementationOnce(() => new Promise<undefined>((resolve) => (finish = () => resolve(undefined))))

    const raising = raiseAlert({ provider: "bsv_bsv", store, logger, app: () => app, now: () => NOW }, alert)

    // Let the alert be stored and its first send start.
    await new Promise((resolve) => setImmediate(resolve))
    expect(bus.emit).toHaveBeenCalledTimes(1)

    await deliverPendingAlerts(store, app, logger, NOW)
    expect(bus.emit).toHaveBeenCalledTimes(1)

    finish()
    await raising
    await deliverPendingAlerts(store, app, logger, NOW + 10_000)
    expect(bus.emit).toHaveBeenCalledTimes(1)
  })

  it("keeps an alert raised with no container pending, and the next job run delivers it", async () => {
    const { store, logger, bus, app, stored } = setup()

    await raiseAlert({ provider: "bsv_bsv", store, logger, app: () => undefined, now: () => NOW }, alert)
    expect((await stored()).state).toBe("pending")
    expect(bus.emit).not.toHaveBeenCalled()

    await deliverPendingAlerts(store, app, logger, NOW)

    expect(bus.emit).toHaveBeenCalledTimes(1)
    expect((await stored()).state).toBe("sent")
  })

  it("marks an alert failed after 9 tries, with one warn line each", async () => {
    const { store, logger, bus, app, stored } = setup()
    let now = NOW

    bus.emit.mockRejectedValue(new Error("bus down"))
    await raiseAlert({ provider: "bsv_bsv", store, logger, app: () => app, now: () => now }, alert)

    for (let i = 0; i < 20; i += 1) {
      now += 600_000
      await deliverPendingAlerts(store, app, logger, now)
    }

    expect(bus.emit).toHaveBeenCalledTimes(9)
    expect(logger.warn).toHaveBeenCalledTimes(9)
    expect(await stored()).toEqual(expect.objectContaining({ state: "failed", attempts: 9 }))
  })

  it("does not send again an alert an earlier version recorded with no value", async () => {
    const { store, logger, bus, app } = setup()

    await store.claimAlert(`late_payment:${A0}:txL`)
    await deliverPendingAlerts(store, app, logger, NOW)

    expect(await raiseAlert({ provider: "bsv_bsv", store, logger, app: () => app }, alert)).toBe(false)
    expect(bus.emit).not.toHaveBeenCalled()
  })

  it("shows the alert in the notifications of Medusa Admin", async () => {
    const { store, logger, notifications, app } = setup()

    await raiseAlert({ provider: "bsv_bsv", store, logger, app: () => app, now: () => NOW }, alert)

    expect(notifications.createNotifications).toHaveBeenCalledTimes(1)
    expect(notifications.createNotifications).toHaveBeenCalledWith({
      to: "",
      channel: "feed",
      template: "admin-ui",
      idempotency_key: `bsv.payment.attention:late_payment:${A0}:txL:${NOW}`,
      data: { title: "BSV payment", description: alert.message },
    })
  })

  it("writes the notification again when Medusa could not, under the same key, and does not send the event twice", async () => {
    const { store, logger, bus, notifications, app, stored } = setup()

    notifications.createNotifications.mockRejectedValueOnce(new Error("deadlock detected"))
    await raiseAlert({ provider: "bsv_bsv", store, logger, app: () => app, now: () => NOW }, alert)

    expect(logger.warn).toHaveBeenCalledWith("Failed to send notification: deadlock detected")
    expect(await stored()).toMatchObject({ state: "pending", attempts: 1, next_at: NOW + 10_000 })

    await deliverPendingAlerts(store, app, logger, NOW + 10_000)

    const keys = notifications.createNotifications.mock.calls.map(([data]) => data.idempotency_key)

    expect(keys).toHaveLength(2)
    expect(keys[1]).toBe(keys[0])
    expect(bus.emit).toHaveBeenCalledTimes(1)
    expect((await stored()).state).toBe("sent")
  })

  it("does not write the notification twice when only the event has to be sent again", async () => {
    const { store, logger, bus, notifications, app, stored } = setup()

    bus.emit.mockRejectedValueOnce(new Error("bus down"))
    await raiseAlert({ provider: "bsv_bsv", store, logger, app: () => app, now: () => NOW }, alert)
    await deliverPendingAlerts(store, app, logger, NOW + 10_000)

    expect(notifications.createNotifications).toHaveBeenCalledTimes(1)
    expect(bus.emit).toHaveBeenCalledTimes(2)
    expect((await stored()).state).toBe("sent")
  })

  it("is not raised, and fails, when the database does not store it: the next try raises it", async () => {
    const { store, logger, bus, notifications, app } = setup()
    const context = { provider: "bsv_bsv", store, logger, app: () => app, now: () => NOW }

    jest.spyOn(store, "claimAlert").mockRejectedValueOnce(new Error("deadlock detected"))

    await expect(raiseAlert(context, alert)).rejects.toThrow(
      "Could not record a BSV payment alert: deadlock detected"
    )
    expect(logger.error).not.toHaveBeenCalled()
    expect(bus.emit).not.toHaveBeenCalled()
    expect(notifications.createNotifications).not.toHaveBeenCalled()

    expect(await raiseAlert(context, alert)).toBe(true)
    expect(logger.error).toHaveBeenCalledWith(alert.message)
    expect(bus.emit).toHaveBeenCalledTimes(1)
    expect(notifications.createNotifications).toHaveBeenCalledTimes(1)
  })

  it("shows an alert that was cleared and raised again as another notification", async () => {
    const { store, logger, notifications, app } = setup()
    const context = { provider: "bsv_bsv", store, logger, app: () => app }

    await raiseAlert({ ...context, now: () => NOW }, alert)
    await store.clearAlert(`late_payment:${A0}:txL`)
    await raiseAlert({ ...context, now: () => NOW + 60_000 }, alert)

    const keys = notifications.createNotifications.mock.calls.map(([data]) => data.idempotency_key)

    expect(new Set(keys).size).toBe(2)
  })

  it("does not say that there is no order when the order could not be read: the event waits, twice at most", async () => {
    const { store, logger, bus, notifications, query, app } = setup()
    const context = { provider: "bsv_bsv", store, logger, app: () => app, now: () => NOW }
    const withSession = { ...alert, session_id: "payses_1" }

    query.graph.mockRejectedValueOnce(new Error("deadlock detected"))
    await raiseAlert(context, withSession)

    // The notification names no order, so it does not wait.
    expect(notifications.createNotifications).toHaveBeenCalledTimes(1)
    expect(bus.emit).not.toHaveBeenCalled()

    await deliverPendingAlerts(store, app, logger, NOW + 10_000)
    expect(bus.emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ cart_id: "cart_1", order_id: "order_1" }) })
    )

    await store.clearAlert(`late_payment:${A0}:txL`)
    query.graph.mockRejectedValue(new Error("deadlock detected"))
    await raiseAlert(context, withSession)
    await deliverPendingAlerts(store, app, logger, NOW + 10_000)
    expect(bus.emit).toHaveBeenCalledTimes(1)

    await deliverPendingAlerts(store, app, logger, NOW + 70_000)
    expect(bus.emit).toHaveBeenCalledTimes(2)
    expect(bus.emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ cart_id: null, order_id: null }) })
    )
  })

  it("still names the cart and the order when the payment session was deleted before the event was sent again", async () => {
    const { store, logger, bus, query, app } = setup()

    bus.emit.mockRejectedValueOnce(new Error("bus down"))
    await raiseAlert(
      { provider: "bsv_bsv", store, logger, app: () => app, now: () => NOW },
      { ...alert, session_id: "payses_1" }
    )
    query.graph.mockResolvedValue({ data: [] })
    await deliverPendingAlerts(store, app, logger, NOW + 10_000)

    expect(bus.emit).toHaveBeenCalledTimes(2)
    expect(bus.emit).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ cart_id: "cart_1", order_id: "order_1" }) })
    )
  })

  it("keeps pending alerts when old window rows are removed", async () => {
    const { store, logger, stored } = setup()

    await raiseAlert({ provider: "bsv_bsv", store, logger, app: () => undefined, now: () => NOW }, alert)
    await store.purgeWindows(NOW + 365 * 86_400_000)

    expect((await stored()).state).toBe("pending")
  })
})
