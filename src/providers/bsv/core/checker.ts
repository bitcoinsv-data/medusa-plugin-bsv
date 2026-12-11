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
  tipWindowId,
} from "./ledger"
import { AppContainer } from "./runtime"
import { Settings } from "./settings"

const DAY_MS = 24 * 60 * 60 * 1000
const HOUR_MS = 60 * 60 * 1000
/**
 * An address is read less often as it ages: at every run until it is this
 * old (3 days)...
 */
export const ORDER_AGE_THRESHOLD_MS = 3 * DAY_MS
/** ... then once per this interval (1 hour). */
export const LOW_FREQUENCY_INTERVAL_MS = HOUR_MS
/** A row Medusa has not finished is announced again at every run for this long. */
const EAGER_MS = 2 * HOUR_MS
/** ... then hourly, until this age. */
const GIVE_UP_MS = 3 * DAY_MS
/** Rows read per run, oldest due first. */
const MAX_DUE = 400
const MAX_EMIT = 100

/**
 * When an address with nothing in progress is read next. An unpaid address
 * is read at every run while it is younger than `ORDER_AGE_THRESHOLD_MS` or
 * would stop being read within the next interval, otherwise once per
 * interval. A settled or canceled address is read once per interval for the
 * rest of its window.
 */
export function idleCheckAt(
  row: Pick<AddressRow, "issued_at" | "watch_until" | "status" | "canceled_at">,
  now: number
): number {
  const unpaid = row.status === "new" && !row.canceled_at

  if (!unpaid) {
    return now + LOW_FREQUENCY_INTERVAL_MS
  }

  const young = now - row.issued_at <= ORDER_AGE_THRESHOLD_MS
  const endsSoon = row.watch_until - now <= LOW_FREQUENCY_INTERVAL_MS

  return young || endsSoon ? now : now + LOW_FREQUENCY_INTERVAL_MS
}

/** The payment session id of an address, for the lines the merchant reads. */
function sessionOf(row: AddressRow): string {
  return row.session_id ?? row.idempotency_key ?? ""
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
  /** Earlier keys whose addresses this provider handed out and still reads. */
  retiredXpubIds?: string[]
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
  private readonly now: () => number
  /** The keys whose addresses this checker reads: the current one, then earlier ones. */
  private readonly keys: string[]

  constructor(private readonly deps: CheckerDeps) {
    this.now = deps.now ?? Date.now
    this.keys = [deps.xpubId, ...(deps.retiredXpubIds ?? [])]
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
          (row) =>
            this.keys.includes(row.xpub_id) &&
            (row.watch_until > now || row.status === "in_progress")
        )
      : await store.dueAddresses(now, MAX_DUE, this.keys)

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

      if (kind === "before_issue") {
        logger.warn(
          `Output ${id} on ${row.id} is older than the address was. It was not counted.`
        )
      }
    }

    let outputs = await store.listOutputs([row.id])

    if (row.status === "canceled" || row.canceled_at) {
      await this.paidLate_(row, outputs)
    }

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
    const next: AddressPatch = {
      ...patch,
      last_checked_at: now,
    }

    if (settled && !row.settled_at) {
      next.watch_until = Math.max(row.watch_until, now + settings.watchDays * DAY_MS)
    }

    // A payment being confirmed, and a new address while its quote runs, are
    // read at every run; other addresses at the pace of idleCheckAt.
    const active =
      (patch.status ?? row.status) === "in_progress" ||
      ((patch.status ?? row.status) === "new" && row.price_locked_until > now)

    next.next_check_at = active
      ? now
      : idleCheckAt(
          {
            issued_at: row.issued_at,
            watch_until: next.watch_until ?? row.watch_until,
            status: patch.status ?? row.status,
            canceled_at: row.canceled_at,
          },
          now
        )

    if (changed) {
      next.observed_seq = row.observed_seq + 1
      next.observed_at = now
    }

    if (row.settled_at !== null) {
      // A row settled before this read keeps what it settled with: only the
      // time of this read and of the next one are written.
      await store.updateAddress(row.id, {
        last_checked_at: now,
        next_check_at: next.next_check_at,
      })

      return changed
    }

    // A run that started long ago must not undo what a newer run settled.
    const written = await store.updateAddress(
      row.id,
      next,
      patch.status === "settled" ? {} : { notSettled: true }
    )

    if (written && row.status === "new" && patch.status === "in_progress") {
      const seen = outputs
        .filter((output) => output.kind === "counted")
        .reduce((sum, output) => sum + output.satoshis, 0)

      logger.info(
        `BSV payment session ${sessionOf(row)}: ${satoshisToBsvString(seen)} BSV payment detected, awaiting confirmations.`
      )
    }

    if (written && (patch.status ?? row.status) === "in_progress") {
      await this.failedToConfirm_(row, outputs, now)
    }

    if (written && patch.status === "settled" && row.status !== "settled") {
      // A payment that confirms after its deadline is captured as usual, and the flag goes.
      for (const txid of new Set(outputs.map((output) => output.txid))) {
        await store.clearAlert(alertKey({ kind: "failed_to_confirm", address: row.id, txid }))
      }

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
   * Paid late on a canceled address: everything the address
   * received, counted before the cancel and late after it, is judged against
   * its quote. When a late output brings that to the amount, the alert goes
   * out once, keyed on that output. Late money that stays short, and late
   * money on top of counted money that had reached the amount already,
   * raise nothing.
   */
  private async paidLate_(row: AddressRow, outputs: OutputRow[]): Promise<void> {
    const received = outputs
      .filter((output) => output.kind === "counted" || output.kind === "late")
      .sort(
        (a, b) =>
          a.first_seen_at - b.first_seen_at ||
          (a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : 0) ||
          a.vout - b.vout
      )

    if (!received.some((output) => output.kind === "late")) {
      return
    }

    const minimum = minimumAcceptedSatoshis(row.expected_satoshis, this.deps.settings.underpaymentTolerance)
    const total = received.reduce((sum, output) => sum + output.satoshis, 0)
    let running = 0
    let reached = -1

    for (const [index, output] of received.entries()) {
      running += output.satoshis

      if (running >= minimum) {
        reached = index
        break
      }
    }

    // Money counted before the cancel that already reached the amount is not
    // Paid late: only an address that late money completes is Paid late.
    if (reached < 0 || received[reached].kind !== "late") {
      return
    }

    const completing = received[reached]

    await this.alert_({
      kind: "late_payment",
      address: row.id,
      satoshis: total,
      txid: completing.txid,
      session_id: row.session_id ?? row.idempotency_key,
      message: `BSV payment session ${sessionOf(row)}: Paid late, ${satoshisToBsvString(total)} BSV (txid ${completing.txid}). Review any late or partial payment before deciding whether to fulfill or refund.`,
    })
  }

  /**
   * Failed to confirm: a payment whose full amount was reached before its
   * quote ran out and that is still not settled `monitoringExpiration`
   * minutes after that is flagged,
   * once. The counted outputs are summed in order of first sight; the one at
   * which the sum first reaches the amount must have been seen by the end of
   * the quote. A payment completed after the quote ran out, or a short one,
   * has no deadline.
   */
  private async failedToConfirm_(row: AddressRow, outputs: OutputRow[], now: number): Promise<void> {
    const { settings } = this.deps
    const counted = outputs
      .filter((output) => output.kind === "counted")
      .sort(
        (a, b) =>
          a.first_seen_at - b.first_seen_at ||
          (a.txid < b.txid ? -1 : a.txid > b.txid ? 1 : 0) ||
          a.vout - b.vout
      )
    const minimum = minimumAcceptedSatoshis(row.expected_satoshis, settings.underpaymentTolerance)
    let running = 0
    const completing = counted.find((output) => (running += output.satoshis) >= minimum)

    if (
      !completing ||
      completing.first_seen_at > row.price_locked_until ||
      now <= row.price_locked_until + settings.monitoringMinutes * 60_000
    ) {
      return
    }

    const earliest = counted[0]
    const seen = counted.reduce((sum, output) => sum + output.satoshis, 0)

    await this.alert_({
      kind: "failed_to_confirm",
      address: row.id,
      satoshis: seen,
      txid: earliest.txid,
      session_id: row.session_id ?? row.idempotency_key,
      message: `BSV payment session ${sessionOf(row)} has payments that failed to confirm on time. Verify the payment independently before changing the status or refunding it.`,
      level: "warn",
    })
  }

  /**
   * The capture gate for a row about to settle. Each transaction is judged
   * on the answer of the first data service that answers for it, read fresh.
   * The heights of those answers replace the stored ones, so a reorg before
   * capture is followed and the row is judged again on the new block.
   * Returns the outputs as they stand after that, whether the gate passed,
   * and whether a height moved.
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
          // Back in the mempool after a reorg.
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

      // The outputs that passed may cover the amount due on their own. An
      // output of a transaction no service answered for must not hold them
      // back: it loses its stored height and is set aside as late when the
      // row settles. An answer that lists an output differently still blocks
      // the capture.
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
          await store.setOutputHeight(output.id, null, { overwrite: true })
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

    return raiseAlert({ provider, store, logger, app, now: this.now }, alert)
  }

  private async emitPending_(now: number): Promise<number> {
    const { store, deps } = { store: this.deps.store, deps: this.deps }
    const pending = await store.unappliedAddresses(MAX_EMIT, this.keys)
    let emitted = 0

    for (const row of pending) {
      const age = now - (row.observed_at ?? now)
      const since = row.last_emitted_at === null ? Infinity : now - row.last_emitted_at

      // The order_not_placed alert went out at the first failure.
      if (age > GIVE_UP_MS) {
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
