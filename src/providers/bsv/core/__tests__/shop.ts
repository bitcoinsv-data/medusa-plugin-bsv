import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { BsvOptions } from "../../types"
import { ObservedOutput } from "../../utils/chain/types"
import { PaymentChecker, RunOptions } from "../checker"
import { settingsFor } from "../settings"
import {
  account,
  buildContainer,
  buildProvider,
  buildRates,
  buildReader,
  truthfulOperators,
} from "./helpers"

export const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const START = Date.UTC(2026, 11, 3, 12, 0, 0)
export const TIP = 1000

export const output = (
  txid: string,
  satoshis: number,
  height: number | null = null,
  vout = 0
): ObservedOutput => ({ txid, vout, satoshis, height })

/**
 * A provider and its check job on one store, one clock and one simulated
 * chain. `chain` holds what the data services list, by address; `services`
 * says how they answer.
 */
export function buildShop(options: Partial<BsvOptions> = {}) {
  const clock = { now: START }

  jest.spyOn(Date, "now").mockImplementation(() => clock.now)

  const chain: Record<string, ObservedOutput[]> = {}
  /** Transactions the services still find by id, although no address lists them. */
  const byId: Record<string, ObservedOutput[]> = {}
  const services = { down: false, partial: false, tip: TIP }
  const rates: any = buildRates()
  const container = buildContainer()
  const reader = {
    ...buildReader(),
    beginRun: jest.fn(),
    tip: jest.fn(async () =>
      services.down ? undefined : { height: services.tip, provider: "whatsonchain" }
    ),
    confirmTransactions: jest.fn(async (txids: string[]) => {
      const result: any = await truthfulOperators({ ...chain, ...byId }, async () => services.tip)(
        services.down ? [] : txids
      )

      result.silent = new Map(
        services.down
          ? []
          : txids.filter((txid) => !result.get(txid)?.length).map((txid) => [txid, 1])
      )

      return result
    }),
    readAddresses: jest.fn(async (watched: { address: string }[]) => {
      const result = new Map()

      if (services.down) {
        return result
      }

      for (const { address } of watched) {
        result.set(address, {
          outputs: chain[address] ?? [],
          reportedBy: ["whatsonchain"],
          complete: !services.partial,
        })
      }

      return result
    }),
  }
  const { provider, store } = buildProvider(options, {
    rates,
    container,
    reader,
    store: new MemoryStore(),
  })
  const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
  const announced: string[] = []
  const events: any[] = []
  /** What Medusa Admin shows. */
  const notifications: any[] = []
  const app = {
    resolve: (key: string) => {
      if (key === Modules.EVENT_BUS) {
        return { emit: async (event: any) => void events.push(event) }
      }

      if (key === Modules.NOTIFICATION) {
        return { createNotifications: async (item: any) => void notifications.push(item) }
      }

      if (key === ContainerRegistrationKeys.QUERY) {
        return { graph: async () => ({ data: [] }) }
      }

      throw new Error(`no ${key}`)
    },
  }
  const pass = (run: RunOptions = {}) =>
    new PaymentChecker({
      provider: "bsv_bsv",
      xpubId: account.id,
      store,
      reader: reader as any,
      settings: settingsFor({ xpub: "x", ...options }),
      logger,
      emit: async (_provider, address) => void announced.push(address),
      app: () => app as any,
      now: () => clock.now,
    }).run(run)

  return {
    clock,
    chain,
    byId,
    services,
    rates,
    container,
    provider,
    store,
    reader,
    logger,
    announced,
    notifications,
    pass,
    /** Moves the clock, then runs the check job once. */
    async after(ms: number) {
      clock.now += ms

      return await pass()
    },
    setPrice(price: number) {
      rates.getRate.mockImplementation(async () => ({
        price,
        source: "bananablocks",
        time: clock.now,
      }))
    },
    async open(amount = 100) {
      const { data } = await provider.initiatePayment({
        amount,
        currency_code: "usd",
        data: { session_id: "payses_1" },
        context: { idempotency_key: "payses_1" },
      } as any)

      return data as any
    },
    /** What the storefront's re-quote route does. */
    async requote(amount = 100) {
      const { data } = await provider.updatePayment({
        amount,
        currency_code: "usd",
        data: { session_id: "payses_1" },
      } as any)

      return data as any
    },
    async session() {
      const { data, status } = await provider.getPaymentStatus({
        data: { session_id: "payses_1" },
      } as any)

      return { ...(data as any), session_status: status }
    },
    alerts: () =>
      events
        .filter((event) => event.name === "bsv.payment.attention")
        .map((event) => ({ kind: event.data.kind, txid: event.data.txid })),
  }
}
