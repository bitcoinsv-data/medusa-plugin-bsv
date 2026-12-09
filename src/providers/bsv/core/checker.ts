import {
  AddressPatch,
  AddressRow,
  BsvStore,
  OutputRow,
} from "../../../modules/bsv-payment/store"
import { scriptForAddress } from "../utils"
import { isOverpaid, minimumAcceptedSatoshis, satoshisToBsvString } from "../utils/amounts"
import { ChainReader, OperatorFact } from "../utils/chain/reader"
import { ObservedOutput } from "../utils/chain/types"
import { alertKey, raiseAlert } from "./alerts"
import { captureVerdict } from "./gate"
import {
  confirmedOutputs,
  inProgressPatch,
  judgeRow,
  kindFor,
  LATE_GRACE_MS,
  tipWindowId,
} from "./ledger"
import { AppContainer, placeFailure } from "./runtime"
import { Settings } from "./settings"

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
/** Rows with nothing in progress are read this often. */
export const IDLE_CHECK_MS = 10 * 60 * 1000
/** A row Medusa has not finished is announced again at every run for this long. */
const EAGER_MS = 2 * HOUR_MS
/** ... then hourly, until this age, when one line asks the merchant to look. */
const GIVE_UP_MS = 3 * DAY_MS
/** Rows read per run, oldest due first. */
const MAX_DUE = 400
const MAX_EMIT = 100
/**
 * A captured payment is read by transaction id until it has this many
 * confirmations, every two minutes, at most this many rows per run, all in one batched read.
 */
export const WATCH_CONFIRMATIONS = 6
export const WATCH_EVERY_MS = 2 * 60 * 1000
const MAX_WATCH = 20
/** Reads in a row, each at least two minutes after the last, that find the transaction nowhere. */
const MISSING_READS = 3
/** Data services that must answer "not found" before a read counts as missing. */
const MISSING_SERVICES = 2

/** The payment session id of an address, for the lines the merchant reads. */
function sessionOf(row: AddressRow): string {
  return row.session_id ?? row.idempotency_key ?? ""
}

/** Why Medusa would not place the order of an address, as the last attempt of this process reported it. */
function reasonFor(address: string): string {
  const reason = placeFailure(address)

  return reason ? ` (${reason})` : ""
}

interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export interface CheckerDeps {
  /** Name of the provider in Medusa, for example `bsv_bsv`. */
  provider: string
  xpubId: string
  store: BsvStore
  reader: ChainReader
  settings: Settings
  logger: Logger
  /** Tells Medusa something was seen on an address. */
  emit(provider: string, address: string): Promise<void>
  /** Where alerts find the event bus. Defaults to the container the process has seen. */
  app?: () => AppContainer | undefined
  now?: () => number
}

/** What a pass reads, and what it is told about the chain. */
export interface RunOptions {
  /** Read only these rows (by address), whether or not they are due. */
  only?: string[]
  /** The chain tip as the live line knows it. It is used for this run only, and the network tip read is skipped. */
  tip?: number
}

export interface CheckSummary {
  read: number
  changed: number
  emitted: number
}

/**
 * One pass of the payment check for one provider: read the due addresses
 * through the data services, record the outputs in the ledger, settle what
 * has enough confirmations and tell Medusa about every address that changed.
 * Everything that matters is written before anything is announced, and an
 * address stays announced until Medusa has finished with it, so a pass that
 * stops half way loses nothing and counts nothing twice.
 */
export class PaymentChecker {
  private static readonly gaveUp = new Set<string>()
  /** Set once the watch has failed, so its failure is logged once. */
  private static watchFailed = false

  private readonly now: () => number

  constructor(private readonly deps: CheckerDeps) {
    this.now = deps.now ?? Date.now
  }

  async run(options: RunOptions = {}): Promise<CheckSummary> {
    const { store, reader } = this.deps
    const now = this.now()
    const summary: CheckSummary = { read: 0, changed: 0, emitted: 0 }
    const targeted = options.only !== undefined
    // The live line's tip serves this run's judgment only. It is never
    // stored: the stored tip, which new addresses are stamped with, comes
    // from the data services alone.
    const tip =
      options.tip !== undefined && options.tip > 0 ? options.tip : await this.refreshTip_(now)
    const due = targeted
      ? (await store.addressesById(options.only!)).filter(
          (row) => row.xpub_id === this.deps.xpubId && row.watch_until > now
        )
      : await store.dueAddresses(now, MAX_DUE, this.deps.xpubId)

    if (due.length) {
      const watched = due.map((row) => ({
        address: row.id,
        script: scriptForAddress(row.id),
      }))
      // A row named by the live line is read at the server that announced it first.
      const observed = await reader.readAddresses(watched, targeted ? { electrumFirst: true } : {})

      for (const row of due) {
        const seen = observed.get(row.id)

        if (!seen) {
          continue
        }

        summary.read += 1

        if (await this.apply_(row, seen.outputs, seen.reportedBy.join(","), tip, now)) {
          summary.changed += 1
        }
      }
    }

    // Rows that waited for a fresh rate are tried again even when unread.
    summary.emitted = await this.emitPending_(now)

    // Captured payments are followed to 6 confirmations. A targeted run (the
    // live line) leaves that to the job.
    if (!targeted) {
      try {
        await this.watchCaptured_(now)
      } catch (error) {
        // Most likely the migration of 1.0.1 has not been run yet: say so once, and go on.
        if (!PaymentChecker.watchFailed) {
          PaymentChecker.watchFailed = true
          this.deps.logger.warn(
            `Watching BSV payments to 6 confirmations failed: ${(error as Error).message}. If the database was not migrated after the update, run npx medusa db:migrate.`
          )
        }
      }
    }

    return summary
  }

  private async refreshTip_(now: number): Promise<number | null> {
    const { store, reader } = this.deps
    const fresh = await reader.tip()

    if (fresh) {
      await store.setWindow(tipWindowId(this.deps.xpubId), { value: `${fresh.height}:${now}` })

      return fresh.height
    }

    // A tip that is too old only understates the confirmations, which is the safe side.
    const stored = await store.getWindow(tipWindowId(this.deps.xpubId))

    return stored?.value ? Number(stored.value.split(":")[0]) : null
  }

  /** Records what was seen on one address. True when it changed. */
  private async apply_(
    initial: AddressRow,
    observed: ObservedOutput[],
    reportedBy: string,
    tip: number | null,
    now: number
  ): Promise<boolean> {
    const { store, settings, logger } = this.deps
    const row = initial
    let changed = false
    const known = new Map(
      (await store.listOutputs([row.id])).map((output) => [output.id, output])
    )

    for (const output of observed) {
      const id = `${output.txid}:${output.vout}`
      const existing = known.get(id)

      if (existing) {
        if (output.height !== null && existing.block_height === null) {
          await store.setOutputHeight(id, output.height)
          changed = true
        }

        continue
      }

      const kind = kindFor(row, output.height)
      const claim = await store.claimOutput({
        id,
        txid: output.txid,
        vout: output.vout,
        address: row.id,
        satoshis: output.satoshis,
        block_height: output.height,
        first_seen_at: now,
        reported_by: reportedBy,
        kind,
      })

      if (!claim.inserted) {
        if (claim.owner !== row.id) {
          logger.warn(
            `Output ${id} was seen on ${row.id} but is already recorded for ${claim.owner}. It was not counted.`
          )
        }

        continue
      }

      changed = true

      if (kind === "late") {
        await this.alert_({
          kind: "late_payment",
          address: row.id,
          satoshis: output.satoshis,
          txid: output.txid,
          session_id: row.session_id,
          message: `BSV payment session ${sessionOf(row)}: Paid late, ${satoshisToBsvString(output.satoshis)} BSV (txid ${output.txid}). Review any late or partial payment before deciding whether to fulfill or refund.`,
        })
      } else if (kind === "before_issue") {
        logger.warn(
          `Output ${id} on ${row.id} is older than the address was. It was not counted.`
        )
      }
    }

    let outputs = await store.listOutputs([row.id])

    // A payment that first shows up after its quote ended is judged against
    // the quote stored on the address: what was sent is worth what it was
    // quoted at, whatever the rate has done since.
    let patch = judgeRow(row, outputs, tip, settings, now)

    if (patch.status === "settled") {
      const gated = await this.gate_(row, outputs, tip, now)

      outputs = gated.outputs

      if (!gated.ok) {
        const counted = outputs.filter((output) => output.kind === "counted")

        // Every output may have been set aside by the gate: nothing to report.
        patch = counted.length ? inProgressPatch(counted, tip) : {}
      } else {
        patch = judgeRow(row, outputs, tip, settings, now)
      }

      if (gated.moved) {
        changed = true
      }
    }

    const meaningful =
      (patch.status !== undefined && patch.status !== row.status) ||
      (patch.confirmations !== undefined && patch.confirmations !== row.confirmations) ||
      (patch.paid_satoshis !== undefined && patch.paid_satoshis !== row.paid_satoshis)

    if (meaningful) {
      changed = true
    }

    const settled = (patch.status ?? row.status) === "settled"
    // A new address stays on the fast pace until the grace after its quote has
    // passed, so a payment the services list late is still read promptly.
    const active =
      (patch.status ?? row.status) === "in_progress" ||
      ((patch.status ?? row.status) === "new" &&
        row.price_locked_until + LATE_GRACE_MS > now)
    const next: AddressPatch = {
      ...patch,
      last_checked_at: now,
      next_check_at: active ? now : now + IDLE_CHECK_MS,
    }

    if (settled && !row.settled_at) {
      next.watch_until = Math.max(row.watch_until, now + settings.watchDays * DAY_MS)
    }

    if (changed) {
      next.observed_seq = row.observed_seq + 1
      next.observed_at = now
    }

    // A run that started long ago must not undo what a newer run settled.
    const written = await store.updateAddress(
      row.id,
      next,
      patch.status === "settled" ? {} : { notSettled: true }
    )

    if (written && patch.status === "settled" && row.status !== "settled") {
      await this.setAsideUnconfirmed_(outputs, tip)

      if (
        isOverpaid(patch.paid_satoshis ?? 0, row.expected_satoshis, settings.overpaymentTolerance)
      ) {
        logger.warn(
          `BSV payment on ${row.id} overpaid: received ${patch.paid_fiat} ${row.currency_code.toUpperCase()} for ${row.fiat_amount} ${row.currency_code.toUpperCase()}. Refund the difference from your wallet.`
        )
      }
    }

    return changed
  }

  /**
   * The capture gate for a row about to settle. Two different data services,
   * each read fresh, must agree on every output being counted. Heights they
   * agree on replace the stored ones, so a reorg before capture is followed
   * and the row is judged again on the new block. Returns the outputs as they
   * stand after that, whether the gate passed, and whether a height moved.
   */
  private async gate_(
    row: AddressRow,
    initial: OutputRow[],
    tip: number | null,
    now: number
  ): Promise<{ ok: boolean; outputs: OutputRow[]; moved: boolean }> {
    const { store, reader, settings, logger } = this.deps
    const script = scriptForAddress(row.id)
    let outputs = initial
    let moved = false
    const facts = new Map<string, OperatorFact[]>()

    // A moved height can change which outputs have enough confirmations, so
    // the new set is gated again, a few times at most.
    for (let round = 0; round < 3; round += 1) {
      const judged = judgeRow(row, outputs, tip, settings, now)

      if (judged.status !== "settled") {
        return { ok: false, outputs, moved }
      }

      const counting = confirmedOutputs(outputs, tip, settings)
      const unread = [...new Set(counting.map((output) => output.txid))].filter(
        (txid) => !facts.has(txid)
      )

      if (unread.length) {
        const read = await reader.confirmTransactions(unread)

        for (const [txid, answers] of read) {
          facts.set(txid, answers)
        }
      }

      const verdict = captureVerdict(counting, facts, script, settings)
      let changedHeight = false

      for (const output of counting) {
        const height = verdict.heights.get(output.id)

        if (height !== undefined && height !== output.block_height) {
          if (row.issued_height !== null && height < row.issued_height) {
            // The services place it before the address existed: old money.
            await store.setOutputKind(output.id, "before_issue")
            logger.warn(
              `Output ${output.id} on ${row.id} is older than the address was. It was not counted.`
            )
          } else {
            await store.setOutputHeight(output.id, height, { overwrite: true })
          }

          changedHeight = true
        } else if (
          output.block_height !== null &&
          verdict.unconfirmed.has(output.id)
        ) {
          // Back in the mempool after a reorg, and two services agree.
          await store.setOutputHeight(output.id, null, { overwrite: true })
          changedHeight = true
        }
      }

      if (changedHeight) {
        moved = true
        outputs = await store.listOutputs([row.id])

        continue
      }

      if (verdict.ok) {
        return { ok: true, outputs, moved }
      }

      // The outputs two services confirm may cover the amount due on their
      // own. An output fewer than two services still list, and that none
      // lists differently, must not hold them back: it loses its stored
      // height and is set aside as late when the row settles. Any
      // disagreement still blocks the capture.
      const confirmed = counting.filter((output) => verdict.passed.has(output.id))
      const rest = counting.filter((output) => !verdict.passed.has(output.id))

      if (
        confirmed.length &&
        rest.length &&
        rest.every((output) => verdict.unlisted.has(output.id)) &&
        confirmed.reduce((sum, output) => sum + output.satoshis, 0) >=
          minimumAcceptedSatoshis(row.expected_satoshis, settings.underpaymentTolerance)
      ) {
        for (const output of rest) {
          if (settings.confirmations === 0) {
            // Without a confirmation to wait for, the height does not take it out of counting.
            await store.setOutputKind(output.id, "late")
          } else {
            await store.setOutputHeight(output.id, null, { overwrite: true })
          }
        }

        moved = true
        outputs = await store.listOutputs([row.id])

        continue
      }

      return { ok: false, outputs, moved }
    }

    return { ok: false, outputs, moved }
  }

  /**
   * Outputs that were not confirmed when the address settled do not count
   * towards it, and are never counted later. A settled address ignores what
   * comes after.
   */
  private async setAsideUnconfirmed_(
    outputs: OutputRow[],
    tip: number | null
  ): Promise<void> {
    const { store, settings } = this.deps
    const confirmed = new Set(confirmedOutputs(outputs, tip, settings).map((output) => output.id))

    for (const output of outputs) {
      if (output.kind === "counted" && !confirmed.has(output.id)) {
        await store.setOutputKind(output.id, "late")
      }
    }
  }

  private alert_(alert: Parameters<typeof raiseAlert>[1]): Promise<boolean> {
    const { provider, store, logger, app } = this.deps

    return raiseAlert({ provider, store, logger, app }, alert)
  }

  /**
   * Reads each settled payment's transactions by txid, every two minutes,
   * until every one has 6 confirmations. All the due rows are read in one
   * batched call. A transaction no data service has (at least two different
   * services said in so many words that they do not know it) on three reads in
   * a row marks the row
   * invalid and tells the merchant; if it is found again the mark is cleared.
   * Medusa's payment and order status are never touched: the merchant decides.
   */
  private async watchCaptured_(now: number): Promise<void> {
    const { store, reader, logger } = this.deps
    const rows = await store.watchedPayments(
      now,
      now - WATCH_EVERY_MS,
      MAX_WATCH,
      this.deps.xpubId
    )

    if (!rows.length) {
      return
    }

    const all = (await store.listOutputs(rows.map((row) => row.id))).filter(
      (output) => output.kind === "counted"
    )
    const read = await reader.confirmTransactions(
      [...new Set(all.map((output) => output.txid))],
    )

    for (const row of rows) {
      const outputs = all.filter((output) => output.address === row.id)
      const txids = [...new Set(outputs.map((output) => output.txid))]

      if (!txids.length) {
        await store.updateAddress(row.id, { watch_done_at: now, last_watch_at: now })

        continue
      }

      const answers = (txid: string) => read.get(txid) ?? []
      const missing = txids.filter(
        (txid) => !answers(txid).length && (read.notFound?.get(txid) ?? 0) >= MISSING_SERVICES
      )
      const patch: AddressPatch = { last_watch_at: now }
      // The flag is announced so the session data (and the order widget) show it.
      // observed_seq and observed_at stay as they are: they time Medusa's own work on the row.
      let announce = false

      if (missing.length) {
        patch.missing_reads = row.missing_reads + 1

        if (patch.missing_reads >= MISSING_READS && !row.invalid_at) {
          patch.invalid_at = now
          announce = true
        }
      } else if (txids.every((txid) => answers(txid).length)) {
        patch.missing_reads = 0

        if (row.invalid_at) {
          patch.invalid_at = null
          announce = true
        }

        const depth = Math.min(
          ...txids.flatMap((txid) =>
            answers(txid).map((answer) => answer.fact.confirmations ?? 0)
          )
        )

        if (depth >= WATCH_CONFIRMATIONS) {
          patch.watch_done_at = now
        }
      }

      await store.updateAddress(row.id, patch)

      if (announce) {
        await this.deps.emit(this.deps.provider, row.id)
      }

      if (patch.invalid_at) {
        const txid = missing[0]
        const lost = outputs.filter((output) => output.txid === txid)

        await this.alert_({
          kind: "invalid",
          address: row.id,
          satoshis: lost.reduce((sum, output) => sum + output.satoshis, 0),
          txid,
          session_id: row.session_id,
          message: `Money that paid this order left the chain (BSV payment session ${sessionOf(row)}): do not ship it until the order page shows it paid again.`,
          level: "warn",
        })
      } else if (patch.invalid_at === null) {
        for (const txid of txids) {
          await store.clearAlert(alertKey({ kind: "invalid", address: row.id, txid }))
        }

        logger.info(`BSV payment session ${sessionOf(row)} is paid in full again.`)
      }
    }
  }

  private async emitPending_(now: number): Promise<number> {
    const { store, deps } = { store: this.deps.store, deps: this.deps }
    const pending = await store.unappliedAddresses(MAX_EMIT, deps.xpubId)
    let emitted = 0

    for (const row of pending) {
      const age = now - (row.observed_at ?? now)
      const since = row.last_emitted_at === null ? Infinity : now - row.last_emitted_at

      if (age > GIVE_UP_MS) {
        if (!PaymentChecker.gaveUp.has(row.id)) {
          PaymentChecker.gaveUp.add(row.id)
          await this.alert_({
            kind: "order_not_placed",
            address: row.id,
            satoshis: row.paid_satoshis || null,
            txid: row.txid,
            session_id: row.session_id,
            message: `BSV: payment session ${sessionOf(row)} is paid in the wallet, but Medusa would not complete its cart${reasonFor(row.id)}. It needs attention: the buyer paid.`,
          })
        }

        continue
      }

      if (age > EAGER_MS && since < HOUR_MS) {
        continue
      }

      await deps.emit(deps.provider, row.id)
      await store.updateAddress(row.id, { last_emitted_at: now })
      emitted += 1
    }

    return emitted
  }
}
