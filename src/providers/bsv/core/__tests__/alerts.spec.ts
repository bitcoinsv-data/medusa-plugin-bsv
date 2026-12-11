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
  const bus = { emit: jest.fn(async () => undefined) }
  const app = { resolve: () => bus } as never
  const stored = async () => JSON.parse((await store.getWindow(`alert:late_payment:${A0}:txL`))!.value!)

  return { store, logger, bus, app, stored }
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

  it("keeps pending alerts when old window rows are removed", async () => {
    const { store, logger, stored } = setup()

    await raiseAlert({ provider: "bsv_bsv", store, logger, app: () => undefined, now: () => NOW }, alert)
    await store.purgeWindows(NOW + 365 * 86_400_000)

    expect((await stored()).state).toBe("pending")
  })
})
