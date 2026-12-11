import { BsvStore } from "../../../../modules/bsv-payment/store"
import { ChainProviderName, PriceProviderName, ProviderLimits } from "../../types"
import { ChainError, ClientHooks } from "./types"

interface Window {
  /** Part of the window id. */
  prefix: string
  spanMs: number
  limit: number
  /** Wait for the next window instead of skipping the service. */
  waitForNext: boolean
}

export interface GuardDeps {
  store: BsvStore
  now: () => number
  sleep: (ms: number) => Promise<void>
}

/** A free account's documented allowance, less a margin where one is advised. */
export const DEFAULT_LIMITS: Record<ChainProviderName | PriceProviderName, ProviderLimits> = {
  // No allowance is documented for the keyless price route; a rate is read once a minute per currency
  coingecko: {},
  // 1 request per second (WhatsOnChain, Rate Limits)
  whatsonchain: { perSecond: 1 },
  // 240 requests per minute per IP, two thirds used so a server out for maintenance cannot refuse us
  bananablocks: { perMinute: 160 },
  // 10 per second and 1000 per day without a key
  bitails: { perSecond: 10, perDay: 1000 },
  // ElectrumR refuses a session at a cost of 10,000 that decays by 1 a second, which is
  // 60 a minute: two thirds are used here, as for BananaBlocks
  electrumr: { perMinute: 40 },
}

const SHORT: Record<ChainProviderName | PriceProviderName, string> = {
  coingecko: "cg",
  whatsonchain: "woc",
  bananablocks: "bb",
  bitails: "bitails",
  electrumr: "er",
}

/**
 * Keeps one data service inside its documented limits across every process,
 * using windows stored in the database, and holds its cooldown.
 */
export class ServiceGuard {
  private readonly windows: Window[]

  constructor(
    readonly name: ChainProviderName | PriceProviderName,
    limits: ProviderLimits | undefined,
    private readonly deps: GuardDeps
  ) {
    const merged = { ...DEFAULT_LIMITS[name], ...limits }
    const prefix = SHORT[name]

    this.windows = []

    if (merged.perSecond) {
      this.windows.push({
        prefix: `${prefix}:s`,
        spanMs: 1000,
        limit: merged.perSecond,
        waitForNext: true,
      })
    }

    if (merged.perMinute) {
      this.windows.push({
        prefix: `${prefix}:m`,
        spanMs: 60_000,
        limit: merged.perMinute,
        waitForNext: false,
      })
    }

    if (merged.perDay) {
      // Paced by the hour so the allowance lasts the whole day.
      this.windows.push({
        prefix: `${prefix}:h`,
        spanMs: 3_600_000,
        limit: Math.max(1, Math.floor(merged.perDay / 24)),
        waitForNext: false,
      })
    }
  }

  private windowId(window: Window, at: number): string {
    return `${window.prefix}:${Math.floor(at / window.spanMs)}`
  }

  async cooldownUntil(): Promise<number | undefined> {
    const row = await this.deps.store.getWindow(`cooldown:${this.name}`)

    return row?.until && row.until > this.deps.now() ? row.until : undefined
  }

  async coolDown(seconds: number): Promise<void> {
    await this.deps.store.setWindow(`cooldown:${this.name}`, {
      until: this.deps.now() + seconds * 1000,
    })
  }

  /** Whether any window still has room, without taking a call. */
  async hasRoom(): Promise<boolean> {
    if (await this.cooldownUntil()) {
      return false
    }

    for (const window of this.windows) {
      // A window that only lasts a second is waited out, not a reason to skip.
      if (window.waitForNext) {
        continue
      }

      const row = await this.deps.store.getWindow(
        this.windowId(window, this.deps.now())
      )

      if (row && row.used >= window.limit) {
        return false
      }
    }

    return true
  }

  /** Throws `no_room`, taking nothing, when this many calls do not fit in the windows. */
  async room(count: number): Promise<void> {
    if (await this.cooldownUntil()) {
      throw new ChainError(`${this.name} is cooling down`, "cooldown")
    }

    for (const window of this.windows) {
      if (window.waitForNext) {
        continue
      }

      const row = await this.deps.store.getWindow(this.windowId(window, this.deps.now()))

      if ((row?.used ?? 0) + count > window.limit) {
        throw new ChainError(`${this.name} has no room in its window`, "no_room")
      }
    }
  }

  /** Takes one call from every window, or throws. */
  async gate(): Promise<void> {
    if (await this.cooldownUntil()) {
      throw new ChainError(`${this.name} is cooling down`, "cooldown")
    }

    for (const window of this.windows) {
      let granted = await this.reserve(window)

      if (!granted && window.waitForNext) {
        const now = this.deps.now()

        await this.deps.sleep(window.spanMs - (now % window.spanMs) + 5)
        granted = await this.reserve(window)
      }

      if (!granted) {
        throw new ChainError(`${this.name} has no room in its window`, "no_room")
      }
    }
  }

  private reserve(window: Window): Promise<boolean> {
    const now = this.deps.now()
    const end = (Math.floor(now / window.spanMs) + 1) * window.spanMs

    return this.deps.store.reserve(this.windowId(window, now), window.limit, end + 3_600_000)
  }

  /** Reads the rate headers of an answer. */
  async observe(result: { status: number; headers: Headers }): Promise<void> {
    if (this.name !== "bananablocks") {
      return
    }

    const remaining = result.headers.get("x-ratelimit-remaining")

    if (remaining !== null && Number(remaining) <= 0) {
      const window = this.windows.find((item) => item.prefix === "bb:m")

      if (window) {
        const now = this.deps.now()
        const end = (Math.floor(now / window.spanMs) + 1) * window.spanMs

        await this.deps.store.setWindow(this.windowId(window, now), {
          used: window.limit,
          until: end + 3_600_000,
        })
      }
    }
  }

  hooks(): ClientHooks {
    return {
      gate: () => this.gate(),
      room: (count) => this.room(count),
      observe: (result) => this.observe(result),
      coolDown: (seconds) => this.coolDown(seconds),
    }
  }
}
