import {
  AddressChange,
  AddressPatch,
  AddressRow,
  BsvStore,
  OutputRow,
} from "../../../modules/bsv-payment/store"
import { scriptForAddress } from "../utils"
import {
  dueSatoshis,
  isOverpaid,
  minimumAcceptedSatoshis,
  satoshisToBsvString,
} from "../utils/amounts"
import { ChainReader, ObservationResult, OperatorFact } from "../utils/chain/reader"
import { ObservedOutput } from "../utils/chain/types"
import { alertKey, raiseAlert } from "./alerts"
import { captureVerdict } from "./gate"
import {
  confirmedOutputs,
  dueFiat,
  inProgressPatch,
  isShort,
  judgeRow,
  kindFor,
  paidRow,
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
/**
 * An unconfirmed payment was dropped by the network when two complete
 * answers at least this far apart (2 minutes) do not list it, and no service
 * finds its transaction.
 */
const DROPPED_AFTER_MS = 2 * 60 * 1000
/** Rows read per run, oldest due first. */
const MAX_DUE = 400
const MAX_EMIT = 100

/**
 * When an address with nothing in progress is read next. An unpaid address,
 * or one that settled short (`short`) and may still receive the rest, is read
 * at every run while it is younger than `ORDER_AGE_THRESHOLD_MS` or would
 * stop being read within the next interval, otherwise once per interval. An
 * address paid in full, or canceled, is read once per interval for the rest
 * of its window.
 */
export function idleCheckAt(
  row: Pick<AddressRow, "issued_at" | "watch_until" | "status" | "canceled_at"> & {
    short?: boolean
  },
  now: number
): number {
  const unpaid = (row.status === "new" && !row.canceled_at) || Boolean(row.short)

  if (!unpaid) {
    return now + LOW_FREQUENCY_INTERVAL_MS
  }

  const young = now - row.issued_at <= ORDER_AGE_THRESHOLD_MS
  const endsSoon = row.watch_until > now && row.watch_until - now <= LOW_FREQUENCY_INTERVAL_MS

  return young || endsSoon ? now : now + LOW_FREQUENCY_INTERVAL_MS
}

/** The payment session id of an address, for the lines the merchant reads. */
function sessionOf(row: AddressRow): string {
  return row.session_id ?? row.idempotency_key ?? ""
}

function outputId(output: Pick<ObservedOutput, "txid" | "vout">): string {
  return `${output.txid}:${output.vout}`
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
      options.tip !== undefined && options.tip > 0
        ? { height: options.tip, fresh: true }
        : await this.refreshTip_(now)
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

        if (await this.apply_(row, seen, tip, now)) {
          summary.changed += 1
        }
      }
    }

    // Rows that waited for a fresh rate are tried again even when unread.
    summary.emitted = await this.emitPending_(now)

    return summary
  }

  private async refreshTip_(now: number): Promise<{ height: number | null; fresh: boolean }> {
    const { store, reader } = this.deps
    const fresh = await reader.tip()

    if (fresh) {
      await store.setWindow(tipWindowId(this.deps.xpubId), { value: `${fresh.height}:${now}` })

      return { height: fresh.height, fresh: true }
    }

    // A tip that is too old only understates the confirmations, which is the safe side.
    const stored = await store.getWindow(tipWindowId(this.deps.xpubId))

    return { height: stored?.value ? Number(stored.value.split(":")[0]) : null, fresh: false }
  }

  /** Records what was seen on one address. True when it changed. */
  private async apply_(
    initial: AddressRow,
    seen: ObservationResult,
    chain: { height: number | null; fresh: boolean },
    now: number
  ): Promise<boolean> {
    const { store, settings, logger } = this.deps
    const observed = seen.outputs
    const tip = chain.height
    // Whether this run knows enough to say that a payment did not confirm.
    let certain = chain.fresh && seen.complete
    let row = initial
    let changed = false
    const known = new Map(
      (await store.listOutputs([row.id])).map((output) => [output.id, output])
    )

    if (await this.bringsRest_(row, observed, known)) {
      const open = { status: "in_progress" as const, settled_at: null }

      // Written before the output is recorded, so that a stop in between
      // leaves an address that is judged again.
      if (!(await store.updateAddress(row.id, open, { settledAt: row.settled_at! }))) {
        return false
      }

      row = { ...row, ...open }
    }

    for (const output of observed) {
      const id = outputId(output)
      const existing = known.get(id)

      if (existing) {
        if (existing.kind === "rejected") {
          // The network has the dropped payment again. The alert first: when
          // the output is not changed after it, the next run does both again.
          await store.clearAlert(
            alertKey({ kind: "payment_dropped", address: row.id, txid: output.txid })
          )
          await store.setOutputKind(id, kindFor(row, output.height), "rejected")
          changed = true
        }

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
        reported_by: seen.reportedBy.join(","),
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

    if (
      row.status === "in_progress" &&
      !row.canceled_at &&
      seen.complete &&
      (await this.setAsideDropped_(row, outputs, observed, now))
    ) {
      outputs = await store.listOutputs([row.id])
      changed = true
    }

    if (row.status === "canceled" || row.canceled_at) {
      // Counted by a run that was reading the address when it was canceled.
      for (const output of outputs.filter((item) => item.kind === "counted")) {
        await store.setOutputKind(output.id, "late")
        output.kind = "late"
        changed = true
      }

      await this.paidLate_(row, outputs)
    }

    // A payment that first shows up after its quote ended is judged against
    // the quote stored on the address: what was sent is worth what it was
    // quoted at, whatever the rate has done since.
    let patch = judgeRow(row, outputs, tip, settings, now)

    if (patch.status === "settled") {
      const gated = await this.gate_(row, outputs, tip, now)

      outputs = gated.outputs
      certain = certain && gated.answered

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

    const settling = patch.status === "settled"
    // The last read of an address, after its window, is done with a complete answer only.
    const checked = seen.complete || row.watch_until > now ? { last_checked_at: now } : {}
    const next: AddressPatch = {
      ...patch,
      ...checked,
    }

    if (settling) {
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
            short: isShort({ ...row, ...patch }, settings),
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
        ...checked,
        next_check_at: next.next_check_at,
      })

      return changed
    }

    // Nothing is written over what happened since this run read the row: the
    // session was canceled, a new price was set, or another run was faster.
    const guard = {
      status: row.status,
      quoteVersion: row.quote_version,
      observedSeq: row.observed_seq,
    }
    let written: boolean

    if (settling) {
      // A payment that confirms after its deadline is captured as usual, and
      // the flag goes. First, so that a stop in between does not leave it.
      for (const txid of new Set(outputs.map((output) => output.txid))) {
        await store.clearAlert(alertKey({ kind: "failed_to_confirm", address: row.id, txid }))
      }

      // Together, so that a stop in between never leaves the rest counted and
      // still asked for, nor an output counted that the row did not settle with.
      written = await store.updateAddresses(
        [
          { address: row.id, patch: next, guard },
          ...(await this.lowerLater_({ ...row, ...patch }, row.paid_satoshis)),
        ],
        this.unconfirmed_(outputs, tip)
      )
    } else {
      written = await store.updateAddress(row.id, next, guard)
    }

    if (!written) {
      // The next run reads the row as it is now.
      await store.updateAddress(row.id, { next_check_at: now })

      return changed
    }

    if (row.status === "new" && patch.status === "in_progress") {
      const seen = outputs
        .filter((output) => output.kind === "counted")
        .reduce((sum, output) => sum + output.satoshis, 0)

      logger.info(
        `BSV payment session ${sessionOf(row)}: ${satoshisToBsvString(seen)} BSV payment detected, awaiting confirmations.`
      )
    }

    if (certain && (patch.status ?? row.status) === "in_progress") {
      await this.failedToConfirm_(row, outputs, now)
    }

    if (
      settling &&
      isOverpaid(patch.paid_satoshis ?? 0, row.expected_satoshis, settings.overpaymentTolerance)
    ) {
      logger.warn(
        `BSV payment on ${row.id} overpaid: received ${patch.paid_fiat} ${row.currency_code.toUpperCase()} for ${row.fiat_amount} ${row.currency_code.toUpperCase()}. Refund the difference from your wallet.`
      )
    }

    return changed
  }

  /**
   * Whether a settled address now receives the rest of its payment: it came
   * up short, no other address completed the payment session, and an output
   * that counts has arrived.
   */
  private async bringsRest_(
    row: AddressRow,
    observed: ObservedOutput[],
    known: Map<string, OutputRow>
  ): Promise<boolean> {
    const { store, settings } = this.deps

    if (row.settled_at === null || !isShort(row, settings)) {
      return false
    }

    const arrived = observed.some((output) => {
      const existing = known.get(outputId(output))

      return (
        (!existing || existing.kind === "rejected") &&
        kindFor({ ...row, status: "in_progress" }, output.height) === "counted"
      )
    })

    if (!arrived) {
      return false
    }

    return !(await this.sessionPaid_(row))
  }

  /** Whether one address of the payment session, this one or another, completed the payment. */
  private async sessionPaid_(row: AddressRow): Promise<boolean> {
    const { store, settings } = this.deps
    const session = row.idempotency_key ? await store.listByKey(row.idempotency_key) : [row]

    return Boolean(paidRow(session, settings))
  }

  /**
   * The addresses handed out after this one were quoted for what it had left
   * outstanding. When more came in on it since (`before` is what it had been
   * paid) and the payment is still short, they ask for that much less, at the
   * price they were quoted at: these are the changes to make.
   */
  private async lowerLater_(row: AddressRow, before: number): Promise<AddressChange[]> {
    const { store, settings } = this.deps

    if (!row.idempotency_key || row.paid_satoshis <= before || !isShort(row, settings)) {
      return []
    }

    const more = [{ ...row, paid_satoshis: row.paid_satoshis - before }]
    const changes: AddressChange[] = []

    for (const later of await store.listByKey(row.idempotency_key)) {
      const fiat = dueFiat(later.fiat_amount, more)

      if (later.sequence_no <= row.sequence_no || later.canceled_at || fiat <= 0) {
        continue
      }

      changes.push({
        address: later.id,
        patch: {
          fiat_amount: fiat,
          expected_satoshis: dueSatoshis(fiat, later.bsv_price),
          quote_version: later.quote_version + 1,
        },
        guard: { quoteVersion: later.quote_version },
      })
    }

    return changes
  }

  /**
   * Sets aside the unconfirmed payments that the network dropped, so that the
   * customer can pay again, and tells the merchant. True when there was one.
   * It counts again if it comes back.
   */
  private async setAsideDropped_(
    row: AddressRow,
    outputs: OutputRow[],
    observed: ObservedOutput[],
    now: number
  ): Promise<boolean> {
    const { store, reader } = this.deps
    const listed = new Set(observed.map(outputId))
    const missingId = (output: OutputRow) => `missing:${output.id}`
    // The merchant may have been told already, by a run that stopped there.
    const forget = (output: OutputRow) =>
      store.clearAlert(alertKey({ kind: "payment_dropped", address: row.id, txid: output.txid }))
    const gone: OutputRow[] = []

    for (const output of outputs) {
      if (output.kind !== "counted" || output.block_height !== null) {
        continue
      }

      const since = (await store.getWindow(missingId(output)))?.value

      if (listed.has(output.id)) {
        if (since) {
          await forget(output)
          await store.setWindow(missingId(output), { until: now })
        }
      } else if (!since) {
        await store.setWindow(missingId(output), { value: String(now), until: now + DAY_MS })
      } else if (now - Number(since) >= DROPPED_AFTER_MS) {
        gone.push(output)
      }
    }

    if (!gone.length) {
      return false
    }

    const answers = await reader.confirmTransactions(gone.map((output) => output.txid))
    // Another address of the session may have completed the payment.
    const paid = await this.sessionPaid_(row)
    let dropped = false

    for (const output of gone) {
      if (answers.get(output.txid)?.length) {
        // A service still has the transaction: the wait starts again.
        await forget(output)
        await store.setWindow(missingId(output), { value: String(now), until: now + DAY_MS })
        continue
      }

      if (!answers.silent?.get(output.txid)) {
        continue
      }

      // Told first: after a stop in between, the next run does both again.
      await this.alert_({
        kind: "payment_dropped",
        address: row.id,
        satoshis: output.satoshis,
        txid: output.txid,
        session_id: row.session_id ?? row.idempotency_key,
        message: `BSV payment session ${sessionOf(row)}: transaction reverted or dropped, ${satoshisToBsvString(output.satoshis)} BSV (txid ${output.txid}).${paid ? "" : " Order remains unpaid."}`,
        level: "warn",
      })
      await store.setOutputKind(output.id, "rejected")
      await store.setWindow(missingId(output), { until: now })
      dropped = true
    }

    return dropped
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
   * whether a height moved, and whether the services answered for every
   * transaction, be it that they do not have it.
   */
  private async gate_(
    row: AddressRow,
    initial: OutputRow[],
    tip: number | null,
    now: number
  ): Promise<{ ok: boolean; outputs: OutputRow[]; moved: boolean; answered: boolean }> {
    const { store, reader, settings, logger } = this.deps
    const script = scriptForAddress(row.id)
    let outputs = initial
    let moved = false
    let answered = true
    const facts = new Map<string, OperatorFact[]>()

    // A moved height can change which outputs have enough confirmations, so
    // the new set is gated again, a few times at most.
    for (let round = 0; round < 3; round += 1) {
      const judged = judgeRow(row, outputs, tip, settings, now)

      if (judged.status !== "settled") {
        return { ok: false, outputs, moved, answered }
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

        answered &&= unread.every((txid) => read.get(txid)?.length || read.silent?.get(txid))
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
        return { ok: true, outputs, moved, answered }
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

      return { ok: false, outputs, moved, answered }
    }

    return { ok: false, outputs, moved, answered }
  }

  /**
   * Outputs that were not confirmed when the address settled do not count
   * towards it, and are never counted later. A settled address ignores what
   * comes after.
   */
  private unconfirmed_(outputs: OutputRow[], tip: number | null): string[] {
    const confirmed = new Set(
      confirmedOutputs(outputs, tip, this.deps.settings).map((output) => output.id)
    )

    return outputs
      .filter((output) => output.kind === "counted" && !confirmed.has(output.id))
      .map((output) => output.id)
  }

  private alert_(alert: Parameters<typeof raiseAlert>[1]): Promise<boolean> {
    const { provider, store, logger, app } = this.deps

    return raiseAlert({ provider, store, logger, app, now: this.now }, alert)
  }

  private async emitPending_(now: number): Promise<number> {
    const { store, deps } = { store: this.deps.store, deps: this.deps }
    // The order_not_placed alert went out at the first failure.
    const pending = await store.unappliedAddresses(MAX_EMIT, this.keys, {
      eagerSince: now - EAGER_MS,
      againBefore: now - HOUR_MS,
      giveUpBefore: now - GIVE_UP_MS,
    })
    let emitted = 0

    for (const row of pending) {
      await deps.emit(deps.provider, row.id)
      await store.updateAddress(row.id, { last_emitted_at: now })
      emitted += 1
    }

    return emitted
  }
}
