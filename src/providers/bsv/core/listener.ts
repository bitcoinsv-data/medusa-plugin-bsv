import { randomUUID } from "node:crypto"

import { AddressRow, BsvStore } from "../../../modules/bsv-payment/store"
import { PLUGIN_VERSION } from "../utils/version"
import {
  ElectrumClient,
  ElectrumClientOptions,
  ElectrumError,
} from "../utils/chain/electrum-client"
import { ServiceGuard } from "../utils/chain/guard"
import { scripthashForAddress } from "../utils/xpub"

/** The name of the lease row for a provider: one holder per deployment. */
export const listenLeaseId = (provider: string) => `lease:listen:${provider}`

/** The holder renews the lease this often, from its own timer. */
export const LEASE_RENEW_MS = 20_000
/** A lease nobody renews frees itself after this long. */
export const LEASE_TTL_MS = 60_000
/** The followed addresses are brought in line with the database this often. */
export const SYNC_MS = 5_000
/** A notification is looked into after this long, together with any others that arrive meanwhile. */
export const CHECK_DELAY_MS = 1_000
/** Scripts followed in one message. */
export const SUBSCRIBE_BATCH = 50
/** Pause between two such messages. */
export const BATCH_PAUSE_MS = 250
/** After the server says the session allowance is used up (-32000), nothing is asked for this long. */
export const ALLOWANCE_PAUSE_MS = 60_000
/** A link down for this long makes the listener try the next server, when there is one. */
export const FAILOVER_MS = 60_000

interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
  debug?(message: string): void
}

export interface ListenerDeps {
  /** Name of the provider in Medusa, for example `bsv_bsv`. */
  provider: string
  xpubId: string
  /** `wss://` addresses, in the order they are tried. */
  servers: string[]
  /** The most addresses followed at once. */
  maxSubscriptions: number
  store: BsvStore
  logger: Logger
  /**
   * Looks at these rows now: the targeted check. `tip` is the height of the
   * newest block the live line has seen, when it knows one.
   */
  check(addresses: string[], tip: number | undefined): Promise<void>
  /** Called with the link while this process holds it, and with undefined when it lets go. */
  onLink?(client: ElectrumClient | undefined): void
  now?: () => number
  /** Replaces parts of the link settings, for tests. */
  client?: Partial<ElectrumClientOptions>
  /** Replaces the timings, for tests. */
  timing?: Partial<{
    leaseRenewMs: number
    leaseTtlMs: number
    syncMs: number
    checkDelayMs: number
    batchPauseMs: number
    allowancePauseMs: number
    failoverMs: number
  }>
}

interface Followed {
  address: string
  /** The status the server last gave, in memory only. Undefined: never followed by this process. */
  status: string | null | undefined
  /** Followed on the link that is open now. */
  live: boolean
  /** Not tried again before this time (a refused subscription). */
  retryAt: number
}

/**
 * The live line to one ElectrumR server, one per provider per process, held by
 * whichever process takes the lease. It follows the script of every address a
 * payment can still arrive on and the newest block. A notice only says
 * "something changed": the listener puts the row first in line for the next
 * check and asks for a check of that row in a moment. It never reads a
 * transaction itself and never writes the ledger, an order or a payment.
 */
export class PaymentListener {
  private readonly holder = randomUUID()
  private readonly now: () => number
  private readonly timing: Required<NonNullable<ListenerDeps["timing"]>>

  private holding = false
  private lastRenew = 0
  private link_?: ElectrumClient
  private serverIndex = 0
  private downSince?: number
  private renewTimer?: ReturnType<typeof setInterval>
  private syncTimer?: ReturnType<typeof setInterval>
  private starting?: Promise<void>
  private syncing = false

  private readonly followed = new Map<string, Followed>()
  private generation = -1
  /** The link generation the newest block is followed on; -1 while it is not. */
  private headersGeneration = -1
  private pausedUntil = 0
  private tip_?: number
  /** The tip before the link was lost, to notice a block that came meanwhile. */
  private tipBefore_?: number
  private lostLogged = false
  /** The reads' guard: a refusal seen on either path pauses both. */
  private readonly guard: ServiceGuard

  private readonly waiting = new Set<string>()
  private checkTimer?: ReturnType<typeof setTimeout>
  private checking = false

  constructor(private readonly deps: ListenerDeps) {
    this.now = deps.now ?? Date.now
    this.timing = {
      leaseRenewMs: LEASE_RENEW_MS,
      leaseTtlMs: LEASE_TTL_MS,
      syncMs: SYNC_MS,
      checkDelayMs: CHECK_DELAY_MS,
      batchPauseMs: BATCH_PAUSE_MS,
      allowancePauseMs: ALLOWANCE_PAUSE_MS,
      failoverMs: FAILOVER_MS,
      ...deps.timing,
    }
    this.guard = new ServiceGuard("electrumr", undefined, {
      store: deps.store,
      now: this.now,
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    })
  }

  /** True while this process holds the lease. */
  get isHolding(): boolean {
    return this.holding
  }

  /** The link, while this process holds the lease. */
  get client(): ElectrumClient | undefined {
    return this.holding ? this.link_ : undefined
  }

  /**
   * The newest block height the live line has seen, while it follows the
   * blocks on the link that is open now. Undefined otherwise.
   */
  get tip(): number | undefined {
    const client = this.link_

    return this.holding && client?.connected && this.headersGeneration === client.generation
      ? this.tip_
      : undefined
  }

  /** Number of scripts followed on the open link. */
  get followedCount(): number {
    return [...this.followed.values()].filter((item) => item.live).length
  }

  /**
   * Called at the start of every job run. Takes the lease when it is free and
   * opens the link; does nothing when another process holds it, and little
   * when this one already does.
   */
  ensure(): Promise<void> {
    this.starting ??= this.take_().finally(() => {
      this.starting = undefined
    })

    return this.starting
  }

  /** Lets go of the lease and closes the link. */
  async stop(): Promise<void> {
    const wasHolding = this.holding

    this.release_()

    if (wasHolding) {
      await this.deps.store
        .releaseNamedLease(listenLeaseId(this.deps.provider), this.holder)
        .catch(() => undefined)
    }
  }

  private async take_(): Promise<void> {
    if (this.holding) {
      return
    }

    const taken = await this.deps.store.acquireNamedLease(
      listenLeaseId(this.deps.provider),
      this.holder,
      this.timing.leaseTtlMs,
      this.now()
    )

    if (!taken) {
      return
    }

    this.holding = true
    this.lastRenew = this.now()
    this.renewTimer = setInterval(() => void this.renew_(), this.timing.leaseRenewMs)
    this.renewTimer.unref?.()
    this.syncTimer = setInterval(() => void this.tick_().catch((error) => this.failed_(error)), this.timing.syncMs)
    this.syncTimer.unref?.()
    // The link opens in the background: the job's sweep must not wait for it.
    void this.open_().catch((error) => this.failed_(error))
  }

  private failed_(error: unknown): void {
    this.deps.logger.debug?.(`Live payment detection hit an error: ${(error as Error)?.message}. The 15 second check covers payments meanwhile.`)
  }

  /** The holder's own timer: renews, or lets go the moment it cannot. */
  private async renew_(): Promise<void> {
    if (!this.holding) {
      return
    }

    try {
      const renewed = await this.deps.store.acquireNamedLease(
        listenLeaseId(this.deps.provider),
        this.holder,
        this.timing.leaseTtlMs,
        this.now()
      )

      if (!renewed) {
        this.deps.logger.debug?.(
          "Live payment detection was taken over by another process. This one closed its link."
        )
        this.release_()

        return
      }

      this.lastRenew = this.now()
    } catch (error) {
      // A lease that could not be renewed for its whole length may be someone else's by now.
      if (this.now() - this.lastRenew >= this.timing.leaseTtlMs) {
        this.deps.logger.debug?.(
          `Live payment detection could not renew its lease and closed its link: ${(error as Error).message}`
        )
        this.release_()
      }
    }
  }

  /** Stops everything this holder started. The lease row is left to expire. */
  private release_(): void {
    this.holding = false

    for (const timer of [this.renewTimer, this.syncTimer]) {
      if (timer) {
        clearInterval(timer)
      }
    }

    this.renewTimer = undefined
    this.syncTimer = undefined

    if (this.checkTimer) {
      clearTimeout(this.checkTimer)
      this.checkTimer = undefined
    }

    this.waiting.clear()
    this.followed.clear()
    this.generation = -1
    this.headersGeneration = -1
    this.tip_ = undefined
    this.tipBefore_ = undefined
    this.downSince = undefined
    this.lostLogged = false

    const client = this.link_

    this.link_ = undefined
    this.deps.onLink?.(undefined)
    client?.removeAllListeners()
    client?.close()
  }

  private async open_(): Promise<void> {
    const url = this.deps.servers[this.serverIndex % this.deps.servers.length]
    const client = new ElectrumClient({
      clientName: `medusa-plugin-bsv ${PLUGIN_VERSION}`,
      autoReconnect: true,
      idleCloseMs: 0,
      logger: this.deps.logger,
      ...this.deps.client,
      url,
    })

    this.link_ = client
    this.generation = -1
    this.headersGeneration = -1
    this.tip_ = undefined
    this.tipBefore_ = undefined
    this.followed.forEach((item) => {
      item.live = false
    })
    client.onNotification("blockchain.scripthash.subscribe", (scripthash, status) =>
      this.onScript_(scripthash, status)
    )
    client.onNotification("blockchain.headers.subscribe", (header) => {
      if (this.link_ === client) {
        void this.onHeader_(header, true)
      }
    })
    client.on("close", () => {
      if (this.link_ !== client) {
        return
      }

      this.downSince ??= this.now()

      if (!this.lostLogged) {
        this.lostLogged = true
        this.deps.logger.warn(
          "Live payment detection lost its link to the ElectrumR server. It reconnects by itself, and the 15 second check covers payments meanwhile."
        )
      }
    })
    client.on("reconnected", () => {
      if (this.link_ === client) {
        this.lostLogged = false
        this.downSince = undefined
        void this.sync_()
      }
    })
    this.deps.onLink?.(client)

    try {
      await client.connect()

      if (this.link_ !== client || !this.holding) {
        return
      }

      this.downSince = undefined
      this.lostLogged = false
      await this.sync_()
    } catch (error) {
      // A link this listener has let go of since says nothing about the one it has now.
      if (this.link_ !== client || !this.holding) {
        return
      }

      this.downSince ??= this.now()
      this.lostLogged = true
      this.deps.logger.warn(
        `Live payment detection could not reach the ElectrumR server (${(error as Error).message}). It tries again by itself, and the 15 second check covers payments meanwhile.`
      )
    }
  }

  private async tick_(): Promise<void> {
    if (!this.holding) {
      return
    }

    const client = this.link_

    if (
      client &&
      !client.connected &&
      this.deps.servers.length > 1 &&
      this.downSince !== undefined &&
      this.now() - this.downSince >= this.timing.failoverMs
    ) {
      // This server has been unreachable for a while: the next one in the list.
      client.removeAllListeners()
      client.close()
      this.serverIndex += 1
      this.downSince = undefined
      await this.open_()

      return
    }

    await this.sync_()
  }

  /**
   * Brings the followed scripts in line with the rows a payment can still
   * arrive on, and, on a link that is new, follows them all again and
   * compares each status with the one remembered.
   */
  private async sync_(): Promise<void> {
    const client = this.link_

    if (this.syncing || !this.holding || !client?.connected) {
      return
    }

    this.syncing = true

    try {
      const now = this.now()

      if (client.generation !== this.generation) {
        this.startLink_(client)
      }

      if (now < this.pausedUntil) {
        return
      }

      // A refusal the reads met pauses the line too.
      const cooling = await this.guard.cooldownUntil()

      if (cooling !== undefined) {
        this.pausedUntil = Math.max(this.pausedUntil, cooling)

        return
      }

      if (this.headersGeneration !== client.generation) {
        await this.followHeaders_(client)

        if (this.now() < this.pausedUntil) {
          return
        }
      }

      const rows = await this.deps.store.activeAddresses(
        this.deps.xpubId,
        now,
        this.deps.maxSubscriptions
      )
      const wanted = new Map<string, AddressRow>()

      for (const row of rows) {
        wanted.set(scripthashForAddress(row.id), row)
      }

      const dropped: string[] = []

      for (const scripthash of [...this.followed.keys()]) {
        if (!wanted.has(scripthash)) {
          this.followed.delete(scripthash)
          dropped.push(scripthash)
        }
      }

      if (dropped.length && client.supportsUnsubscribe) {
        // Only from protocol 1.4.2. Otherwise the server keeps sending, and the notices are ignored.
        for (let start = 0; start < dropped.length; start += SUBSCRIBE_BATCH) {
          await client
            .batch(
              dropped
                .slice(start, start + SUBSCRIBE_BATCH)
                .map((scripthash): [string, unknown[]] => ["blockchain.scripthash.unsubscribe", [scripthash]])
            )
            .catch(() => undefined)
        }
      }

      const toFollow: string[] = []

      for (const [scripthash, row] of wanted) {
        const item = this.followed.get(scripthash)

        if (!item) {
          this.followed.set(scripthash, {
            address: row.id,
            status: undefined,
            live: false,
            retryAt: 0,
          })
          toFollow.push(scripthash)
        } else if (!item.live && item.retryAt <= now) {
          toFollow.push(scripthash)
        }
      }

      await this.follow_(client, toFollow)
    } catch (error) {
      this.deps.logger.debug?.(`Live payment detection could not update its list: ${(error as Error).message}`)
    } finally {
      this.syncing = false
    }
  }

  /** A link that is new: its subscriptions start empty, and a block may have come while it was away. */
  private startLink_(client: ElectrumClient): void {
    const fresh = this.generation !== -1

    // The tip of the old link is kept only to notice a block that came meanwhile.
    this.tipBefore_ = fresh ? this.tip_ ?? this.tipBefore_ : undefined
    this.tip_ = undefined
    this.generation = client.generation
    this.headersGeneration = -1
    this.followed.forEach((item) => {
      item.live = false
    })

    this.deps.logger.info(
      `Live payment detection is connected to ${client.url} (${client.serverVersion || "ElectrumR"}, protocol ${client.protocol}).`
    )
  }

  /** Follows the newest block on the link. Tried again at every sync until it works. */
  private async followHeaders_(client: ElectrumClient): Promise<void> {
    const generation = client.generation

    try {
      const header = (await client.request("blockchain.headers.subscribe")) as { height?: unknown } | undefined
      const height = header?.height

      if (
        this.link_ !== client ||
        client.generation !== generation ||
        !Number.isInteger(height) ||
        (height as number) <= 0
      ) {
        return
      }

      const before = this.tipBefore_

      this.tip_ = height as number
      this.tipBefore_ = undefined
      this.headersGeneration = generation

      if (before !== undefined && (height as number) > before) {
        // A block came while the link was down.
        void this.onHeader_(header, false)
      }
    } catch (error) {
      await this.afterError_(error)
    }
  }

  /** Follows scripts in paced batches. A status that differs from the one remembered nudges its row. */
  private async follow_(client: ElectrumClient, scripthashes: string[]): Promise<void> {
    const changed: string[] = []

    for (let start = 0; start < scripthashes.length; start += SUBSCRIBE_BATCH) {
      if (start > 0) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, this.timing.batchPauseMs)

          timer.unref?.()
        })
      }

      if (!this.holding || this.link_ !== client || !client.connected || this.now() < this.pausedUntil) {
        break
      }

      const batch = scripthashes.slice(start, start + SUBSCRIBE_BATCH)
      const outcomes = await client.batch(
        batch.map((scripthash): [string, unknown[]] => ["blockchain.scripthash.subscribe", [scripthash]])
      )

      for (const [position, outcome] of outcomes.entries()) {
        const item = this.followed.get(batch[position])

        if (!item) {
          continue
        }

        if (outcome.status === "fulfilled") {
          const status = typeof outcome.value === "string" ? outcome.value : null

          // Nothing remembered and something there: a payment may have come while this process was away.
          if (item.status === undefined ? status !== null : item.status !== status) {
            changed.push(item.address)
          }

          item.status = status
          item.live = true
        } else {
          // An allowance pause covers every script; any other refusal waits a minute for this one.
          if (
            !(await this.afterError_(outcome.reason)) &&
            !(outcome.reason instanceof ElectrumError && outcome.reason.kind === "closed")
          ) {
            item.retryAt = this.now() + 60_000
          }
        }
      }

      if (this.now() < this.pausedUntil) {
        break
      }
    }

    if (changed.length) {
      await this.wake_(changed)
    }
  }

  /**
   * `-32000` means the session allowance is used up: pause, never retry in a
   * loop. The reads over the same session pause for as long.
   */
  private async afterError_(error: unknown): Promise<boolean> {
    if (error instanceof ElectrumError && error.kind === "server" && error.code === -32000) {
      if (this.now() >= this.pausedUntil) {
        this.deps.logger.debug?.(
          "The ElectrumR server says the session allowance is used up. Live payment detection waits a minute. The 15 second check covers payments meanwhile."
        )
      }

      this.pausedUntil = this.now() + this.timing.allowancePauseMs
      await this.guard.coolDown(this.timing.allowancePauseMs / 1000).catch(() => undefined)

      return true
    }

    return false
  }

  private onScript_(scripthash: unknown, status: unknown): void {
    const item = typeof scripthash === "string" ? this.followed.get(scripthash) : undefined

    if (!item || !item.live) {
      return
    }

    const next = typeof status === "string" ? status : null

    // The same notice again: nothing new to look at.
    if (item.status === next) {
      return
    }

    item.status = next
    void this.wake_([item.address])
  }

  /** A new block: every row in progress is looked at, so capture follows it. */
  private async onHeader_(header: unknown, notice: boolean): Promise<void> {
    const height = (header as { height?: unknown } | undefined)?.height

    if (!Number.isInteger(height) || (height as number) <= 0) {
      return
    }

    if (notice) {
      this.tip_ = height as number
    }

    try {
      const rows = await this.deps.store.activeAddresses(
        this.deps.xpubId,
        this.now(),
        this.deps.maxSubscriptions
      )
      const progressing = rows.filter((row) => row.status === "in_progress").map((row) => row.id)

      if (progressing.length) {
        await this.wake_(progressing)
      }
    } catch (error) {
      this.deps.logger.debug?.(`Live payment detection could not look at a new block: ${(error as Error).message}`)
    }
  }

  /** Puts rows first in line for the next check and asks for a check of them in a moment. */
  private async wake_(addresses: string[]): Promise<void> {
    try {
      await this.deps.store.nudge(addresses)
    } catch (error) {
      this.deps.logger.debug?.(`Live payment detection could not mark a row: ${(error as Error).message}`)
    }

    for (const address of addresses) {
      this.waiting.add(address)
    }

    this.arm_()
  }

  private arm_(): void {
    if (this.checkTimer || this.checking || !this.waiting.size || !this.holding) {
      return
    }

    this.checkTimer = setTimeout(() => void this.fire_(), this.timing.checkDelayMs)
    this.checkTimer.unref?.()
  }

  /** One targeted check for everything that came in meanwhile. */
  private async fire_(): Promise<void> {
    this.checkTimer = undefined

    if (!this.holding || !this.waiting.size) {
      return
    }

    const addresses = [...this.waiting]

    this.waiting.clear()
    this.checking = true

    try {
      // Only a tip the line follows now is handed over.
      await this.deps.check(addresses, this.tip)
    } catch (error) {
      // The rows stay first in line, so the next sweep reads them.
      this.deps.logger.debug?.(`The check of a live payment notice failed: ${(error as Error).message}`)
    } finally {
      this.checking = false
      this.arm_()
    }
  }
}
