import {
  AuthorizePaymentInput,
  AuthorizePaymentOutput,
  CancelPaymentInput,
  CancelPaymentOutput,
  CapturePaymentInput,
  CapturePaymentOutput,
  DeletePaymentInput,
  DeletePaymentOutput,
  GetPaymentStatusInput,
  GetPaymentStatusOutput,
  InitiatePaymentInput,
  InitiatePaymentOutput,
  Logger,
  ProviderWebhookPayload,
  RefundPaymentInput,
  RefundPaymentOutput,
  RetrievePaymentInput,
  RetrievePaymentOutput,
  UpdatePaymentInput,
  UpdatePaymentOutput,
  WebhookActionResult,
} from "@medusajs/framework/types"
import {
  AbstractPaymentProvider,
  BigNumber,
  MedusaError,
  PaymentActions,
  PaymentSessionStatus,
} from "@medusajs/framework/utils"

import {
  AddressRow,
  BsvStore,
  OutputRow,
} from "../../../modules/bsv-payment/store"
import {
  BsvOptions,
  BsvPayment,
  BsvPaymentData,
  BsvPaymentStatus,
  PaymentProviderKeys,
} from "../types"
import {
  deriveAddress,
  dueSatoshis,
  isP2pkhAddress,
  minimumAcceptedSatoshis,
  ParsedXpub,
  parseXpub,
  satoshisToBsvString,
  scriptForAddress,
} from "../utils"
import { ChainReader, HistoryAnswer } from "../utils/chain/reader"
import { PriceUnavailableError, RateClient } from "../utils/rates"
import { idleCheckAt } from "./checker"
import {
  activeRow,
  dueFiat,
  isOverInSession,
  isShort,
  kindFor,
  roundFiat,
  tipWindowId,
  totalFiat,
} from "./ledger"
import { raiseAlert } from "./alerts"
import { appContainer, bindContainer, sharedStore } from "./runtime"
import {
  bsvProviders,
  deprecationWarning,
  priceLimits,
  priceLimitsWarning,
  Settings,
  settingsFor,
  validateOptions,
} from "./settings"

/**
 * Payment session statuses a webhook can still move forward, used to narrow
 * the search when mapping an address back to a session.
 */
const OPEN_SESSION_STATUSES = [
  PaymentSessionStatus.PENDING,
  PaymentSessionStatus.PENDING_AUTHORIZATION,
  PaymentSessionStatus.REQUIRES_MORE,
  PaymentSessionStatus.AUTHORIZED,
]

/** A cached chain tip older than this is not used to mark where an address starts. */
const TIP_MAX_AGE_MS = 2 * 60 * 60 * 1000
/** Addresses read ahead in one history call: the bulk routes take 20. */
const LOOK_AHEAD = 20
/** Indexes one issuance may go through, skipped ones included. */
const MAX_ATTEMPTS = 1000
/** The first hardened index: receive addresses stay below it. */
const MAX_INDEX = 0x80000000
const DAY_MS = 24 * 60 * 60 * 1000

/** The next addresses of the account, read ahead for the issuance check. */
interface LookAhead {
  /** Addresses this store already handed out. */
  own: Set<string>
  /** Addresses the data services were asked about. One missing from `answers` had no answer. */
  read: Set<string>
  answers: Map<string, HistoryAnswer>
}


type InjectedDependencies = {
  logger: Logger
  [key: string]: unknown
}

type SessionInput = {
  data?: Record<string, unknown>
  context?: { idempotency_key?: string | null }
}

/**
 * Every address handed
 * out for a session is a payment row with its own fiat quote, kept in the
 * plugin's tables. The check job records the outputs it finds and settles a
 * row once every counted output has the required confirmations. When a settled
 * row came in short, the remainder is quoted on a fresh address at the current
 * rate, and the session is complete once the settled rows add up to the order
 * total. The session data is a mirror that is rebuilt from the tables on every
 * call and never read back as truth.
 */
abstract class BsvBase extends AbstractPaymentProvider<BsvOptions> {
  protected readonly options_: BsvOptions
  protected readonly logger_: Logger
  protected readonly settings_: Settings
  protected readonly xpub_: ParsedXpub
  protected store_?: BsvStore
  protected reader_?: ChainReader
  protected rates_?: RateClient

  /** Whether the ignored price limits were reported in this process. */
  private static hasWarnedPriceLimits = false

  static validateOptions(options: BsvOptions): void {
    validateOptions(options)

    // A setting that cannot work but is not fatal: one warning at load, and
    // the start goes on.
    const ignored = priceLimitsWarning(options)

    if (ignored && !BsvBase.hasWarnedPriceLimits) {
      BsvBase.hasWarnedPriceLimits = true
      console.warn(ignored)
    }
  }

  protected constructor(container: InjectedDependencies, options: BsvOptions) {
    super(container, options)

    this.options_ = options
    this.logger_ = container.logger
    this.settings_ = settingsFor(options)
    this.xpub_ = parseXpub(options.xpub)

    // The payment module's container carries Medusa's shared database
    // connection; the job and the routes hand it over too.
    bindContainer(container)

    const deprecated = deprecationWarning(options)

    if (deprecated) {
      this.logger_.warn(deprecated)
    }
  }

  get requiredConfirmations(): number {
    return this.settings_.confirmations
  }

  get priceLockSeconds(): number {
    return this.settings_.priceLockSeconds
  }

  get underpaymentTolerance(): number {
    return this.settings_.underpaymentTolerance
  }

  get overpaymentTolerance(): number {
    return this.settings_.overpaymentTolerance
  }

  protected get store(): BsvStore {
    this.store_ ??= sharedStore()

    return this.store_
  }

  protected get reader(): ChainReader {
    this.reader_ ??= new ChainReader({
      providers: this.options_.chainProviders,
      network: this.xpub_.network,
      store: this.store,
      logger: this.logger_,
    })

    return this.reader_
  }

  protected get rates(): RateClient {
    this.rates_ ??= new RateClient({
      providers: this.options_.priceProviders,
      store: this.store,
      logger: this.logger_,
      // A service read for prices too counts against its one limit.
      limits: priceLimits(this.options_),
    })

    return this.rates_
  }

  async initiatePayment({
    amount,
    currency_code,
    data,
    context,
  }: InitiatePaymentInput): Promise<InitiatePaymentOutput> {
    if (!this.rates.quotes(currency_code)) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        `The price feeds do not quote ${currency_code.toUpperCase()}, so BSV cannot price an amount in it. Supported currencies: ${this.rates.currencies.join(", ")}`
      )
    }

    const fiatAmount = roundFiat(new BigNumber(amount).numeric, currency_code)

    if (!(fiatAmount > 0)) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        `Payment amount must be greater than 0, got ${String(amount)} ${currency_code.toUpperCase()}`
      )
    }

    // Only here is the idempotency key the payment session id. Later calls
    // carry the id of a capture, a refund or a payment instead, so they read
    // the session id from the data this provider returned.
    const key = this.sessionKey_({ data }, context?.idempotency_key)

    if (!key) {
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        "BSV requires a Medusa payment session ID."
      )
    }

    // The same session asking again gets the same address.
    const existing =
      (await this.store.findPrimaryByKey(key)) ??
      (await this.newPayment_(key, 0, fiatAmount, currency_code))
    const { data: sessionData } = await this.sessionData_(key)

    return {
      id: existing.id,
      data: sessionData,
      status: PaymentSessionStatus.PENDING,
    }
  }

  /**
   * Brings the active address' quote up to date:
   *
   * - nothing seen yet: re-quote the outstanding fiat at the current rate once
   *   the price lock has expired and the data services answer that nothing was
   *   paid, or when the order total changed. The address stays.
   * - payment in progress: leave it alone, the customer sent what was quoted.
   * - settled short: hand out a new address for the remainder at the current
   *   rate. The settled row stays as the record of the partial payment.
   */
  async updatePayment({
    amount,
    currency_code,
    data,
    context,
  }: UpdatePaymentInput): Promise<UpdatePaymentOutput> {
    const key = this.requireKey_({ data, context })
    const loaded = await this.sessionData_(key)
    const { rows, active } = loaded
    const fiatAmount = roundFiat(new BigNumber(amount).numeric, currency_code)
    const totalChanged =
      fiatAmount !== loaded.data.fiat_amount ||
      currency_code.toLowerCase() !== active.currency_code.toLowerCase()
    // What is still due, with each address' payment valued at the rate it was
    // quoted at and nothing rounded to the currency: the amount due stays
    // exact and only the coin amount is rounded, up. A shortfall
    // smaller than the currency's smallest unit still gets a remainder.
    const outstanding = dueFiat(fiatAmount, rows)

    if (active.status === "new" && !active.canceled_at) {
      const quoteExpired = active.price_locked_until <= Date.now()

      if (
        outstanding > 0 &&
        (totalChanged || (quoteExpired && (await this.nothingPaid_(active))))
      ) {
        await this.quotePayment_(active, outstanding, currency_code)
      } else if (quoteExpired) {
        await this.keepWatching_(active)
      }
    } else if (
      active.status === "settled" &&
      isShort(active, this.settings_) &&
      outstanding > 0
    ) {
      await this.newPayment_(key, active.sequence_no + 1, outstanding, currency_code)
    }

    const rebuilt = await this.sessionData_(key)

    return {
      data: rebuilt.data,
      status: this.getStatusFor_(rebuilt.data),
    }
  }

  async authorizePayment(
    input: AuthorizePaymentInput
  ): Promise<AuthorizePaymentOutput> {
    const key = this.sessionKey_(input)

    // Asking to authorize is a request to look again: check the active address now.
    if (key) {
      const rows = await this.store.listByKey(key)
      const active = rows.length ? activeRow(rows, this.settings_) : undefined

      if (active && active.status !== "settled") {
        await this.store.updateAddress(active.id, { next_check_at: Date.now() })
      }
    }

    return await this.getPaymentStatus(input)
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const { data } = await this.sessionData_(this.requireKey_(input))

    return { data, status: this.getStatusFor_(data) }
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const { data } = await this.sessionData_(this.requireKey_(input))

    return { data }
  }

  /**
   * BSV arrives in the merchant's wallet directly, so there is nothing to
   * settle with a provider. Capturing records that the settled payments cover
   * the order.
   */
  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const key = this.requireKey_(input)
    const { data, active } = await this.sessionData_(key)

    if (!this.isPaid_(data)) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        `Cannot capture ${data.address}: ${data.paid_fiat} of ${data.fiat_amount} ${data.currency_code} settled`
      )
    }

    const capturedAt = active.captured_at ?? Date.now()

    if (!active.captured_at) {
      await this.store.updateAddress(active.id, { captured_at: capturedAt })
    }

    return { data: { ...data, captured_at: capturedAt } }
  }

  /**
   * BSV payments are irreversible and the provider holds no funds. Refunds
   * are a transfer the merchant makes from their own wallet.
   */
  async refundPayment(_: RefundPaymentInput): Promise<RefundPaymentOutput> {
    throw new MedusaError(
      MedusaError.Types.NOT_ALLOWED,
      "BSV payments cannot be refunded through this plugin. Send the refund from the wallet that received the payment and record it outside of Medusa."
    )
  }

  /**
   * Stops tracking the payment as an open one. The address stays valid on
   * chain, so a payment that arrives afterwards is still recorded, as late,
   * and can be reconciled manually. An address that already settled, or has
   * a payment counted on it, is never canceled: Medusa also calls this when
   * it fails to place the order of a paid session, and removing a session
   * does not return the money. Such an address keeps being watched. A full
   * payment that settled is refused: Medusa would mark it as canceled, delete
   * the session and ask the customer to pay again. This way it keeps both, and
   * the order is placed at the next try.
   */
  async cancelPayment(input: CancelPaymentInput): Promise<CancelPaymentOutput> {
    return await this.cancel_(input, false)
  }

  /**
   * Medusa also cancels a payment when authorization fails (a lock timeout,
   * say) or a cart completion is rolled back, and the order is often placed
   * on the retry. Only the deletion of the session tells the merchant that
   * money came in for a session that is gone.
   */
  private async cancel_(
    input: CancelPaymentInput,
    deleted: boolean
  ): Promise<CancelPaymentOutput> {
    const key = this.sessionKey_(input)
    const rows = key ? await this.store.listByKey(key) : []

    if (!key || !rows.length) {
      return { data: input.data }
    }

    if (!deleted && rows.some((row) => row.status === "settled" && !isShort(row, this.settings_))) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        `Payment session with id: ${key} can't be canceled because it has a captured payment`
      )
    }

    const now = Date.now()
    const outputs = await this.store.listOutputs(rows.map((row) => row.id))

    for (const row of rows) {
      if (row.canceled_at) {
        continue
      }

      if (row.status === "settled") {
        // A settled row is never canceled, but money was received for a
        // session that is being removed.
        if (deleted && row.paid_satoshis > 0) {
          await this.alert_({
            kind: "paid_session_deleted",
            address: row.id,
            satoshis: row.paid_satoshis,
            txid: row.txid,
            session_id: row.session_id ?? key,
            message: deletedPaidSession(row.session_id ?? key),
          })
        }

        continue
      }

      const counted = outputs.filter(
        (output) => output.address === row.id && output.kind === "counted"
      )

      if (row.status === "in_progress" || counted.length) {
        for (const output of counted) {
          if (!deleted) {
            this.logger_.error(
              `A payment was already received for a payment session that is being canceled. Address ${row.id}, transaction ${output.txid}, ${output.satoshis} satoshis. The address stays watched.`
            )

            continue
          }

          await this.alert_({
            kind: "paid_session_deleted",
            address: row.id,
            satoshis: output.satoshis,
            txid: output.txid,
            session_id: row.session_id ?? key,
            message: deletedPaidSession(row.session_id ?? key),
          })
        }

        continue
      }

      const watchUntil = Math.max(row.watch_until, now + this.settings_.watchDays * DAY_MS)

      const canceled = await this.store.updateAddress(
        row.id,
        {
          canceled_at: now,
          status: "canceled",
          // Read once an hour for the rest of the watch window.
          next_check_at: idleCheckAt(
            { issued_at: row.issued_at, watch_until: watchUntil, status: "canceled", canceled_at: now },
            now
          ),
          watch_until: watchUntil,
        },
        { status: "new" }
      )

      if (!canceled) {
        // The check job recorded a payment meanwhile: look again.
        return await this.cancel_(input, deleted)
      }
    }

    // Medusa does not read the answer when it deletes a session.
    if (deleted) {
      return { data: input.data }
    }

    const { data } = await this.sessionData_(key)

    return { data }
  }

  async deletePayment(input: DeletePaymentInput): Promise<DeletePaymentOutput> {
    return await this.cancel_(input, true)
  }

  /**
   * Handles the event the check job emits when it saw something new on an
   * address. The answer depends only on the plugin's own tables, so a forged
   * request to Medusa's public webhook route can only make us read our own
   * database again.
   */
  async getWebhookActionAndData({
    data,
  }: ProviderWebhookPayload["payload"]): Promise<WebhookActionResult> {
    const address = (data as { address?: unknown } | undefined)?.address

    if (!isP2pkhAddress(address)) {
      return { action: PaymentActions.NOT_SUPPORTED }
    }

    const row = await this.store.getAddress(address)

    if (!row || (row.xpub_id !== this.xpub_.id && !(await this.issuedHere_(row.xpub_id)))) {
      this.logger_.warn(
        `Received a BSV payment event for ${address}, which is not an address of this store.`
      )
      return { action: PaymentActions.NOT_SUPPORTED }
    }

    const sessionId = await this.confirmSession_(row)

    if (!sessionId || !row.idempotency_key) {
      return { action: PaymentActions.NOT_SUPPORTED }
    }

    const { data: updated } = await this.sessionData_(row.idempotency_key)

    // Only the action and the session id travel back to the payment module, so
    // what was seen is written to the session here. Without it, the
    // authorization that follows would read a session that has no record of
    // this payment.
    const written = await this.persistSessionData_(sessionId, updated)
    const { observed_seq: latest } = (await this.store.getAddress(row.id)) ?? row

    if (!written || latest !== row.observed_seq) {
      // Not written, or written over what another run saw meanwhile. The order
      // is still placed now. The address counts as changed again, so that the
      // job announces it once more and the session is written then.
      await this.store.updateAddress(
        row.id,
        { observed_seq: latest + 1 },
        { observedSeq: latest }
      )
    }

    const webhookData = {
      session_id: sessionId,
      amount: updated.fiat_amount,
    }

    // PENDING_AUTHORIZATION places the order; PENDING (nothing seen) does not.
    switch (this.getStatusFor_(updated)) {
      case PaymentSessionStatus.CAPTURED:
        return { action: PaymentActions.SUCCESSFUL, data: webhookData }
      case PaymentSessionStatus.AUTHORIZED:
        return { action: PaymentActions.AUTHORIZED, data: webhookData }
      case PaymentSessionStatus.PENDING_AUTHORIZATION:
        return { action: PaymentActions.PENDING_AUTHORIZATION, data: webhookData }
      default:
        return { action: PaymentActions.PENDING, data: webhookData }
    }
  }

  /**
   * The link made when the address was handed out decides, so an address
   * stays with the session it was made for: the payment session the
   * address was handed out for is credited when it is one of the open
   * sessions that carry the address, whatever other sessions carry it.
   */
  protected async confirmSession_(row: AddressRow): Promise<string | undefined> {
    if (row.session_id) {
      return row.session_id
    }

    if (!row.idempotency_key) {
      return undefined
    }

    // The session may show an address it was handed later, for the rest of a short payment.
    const others = (await this.store.listByKey(row.idempotency_key))
      .map((item) => item.id)
      .filter((address) => address !== row.id)
      .reverse()

    for (const address of [row.id, ...others]) {
      const sessions = await this.findSessionsByAddress_(address)
      const issuing = sessions.find((session) => session.id === row.idempotency_key)

      if (issuing) {
        await this.store.updateAddress(row.id, { session_id: issuing.id })

        return issuing.id
      }
    }

    return undefined
  }

  /**
   * Whether an address of an earlier key was handed out by this provider:
   * the check job keeps the provider of each key in the window row
   * `issuer:<key>`.
   */
  protected async issuedHere_(xpubId: string): Promise<boolean> {
    const issuer = await this.store.getWindow(`issuer:${xpubId}`)

    return Boolean(issuer?.value) && issuer!.value === this.providerName_()
  }

  protected async findSessionsByAddress_(
    address: string
  ): Promise<{ id: string; data: Record<string, unknown> }[]> {
    const paymentSessionService = (this.container as Record<string, any>)
      .paymentSessionService

    if (!paymentSessionService) {
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        "Could not resolve payment sessions to match the BSV payment against"
      )
    }

    // Filtering on the JSON column keeps this to the matching rows instead of
    // loading every open session in the store.
    const sessions: { id: string; data: Record<string, unknown> }[] =
      await paymentSessionService.list(
        { status: OPEN_SESSION_STATUSES, data: { address } },
        { select: ["id", "data"] }
      )

    return sessions.filter((session) => session.data?.address === address)
  }

  /** False when the session is there and could not be written. */
  protected async persistSessionData_(
    sessionId: string,
    data: BsvPaymentData
  ): Promise<boolean> {
    const paymentSessionService = (this.container as Record<string, any>)
      .paymentSessionService

    try {
      await paymentSessionService.update({ id: sessionId, data })

      return true
    } catch (error) {
      this.logger_.warn(
        `Could not record the BSV payment on payment session ${sessionId}: ${(error as Error).message}`
      )

      // A session that was deleted has nothing to write to.
      return (error as { type?: string }).type === MedusaError.Types.NOT_FOUND
    }
  }

  /** Raises a merchant alert: the log line, the event and the notification. */
  protected alert_(alert: Parameters<typeof raiseAlert>[1]): Promise<boolean> {
    return raiseAlert(
      {
        provider: this.providerName_(),
        store: this.store,
        logger: this.logger_,
      },
      alert
    )
  }

  /**
   * The name Medusa gives this provider (`bsv_<id>`), found in the config
   * through the first container a job or route handed over. The provider is
   * not told its own id, so the default is used until then.
   */
  private providerName_(): string {
    const fallback = `bsv_${PaymentProviderKeys.BSV}`
    const app = appContainer()

    if (!app) {
      return fallback
    }

    try {
      const mine = bsvProviders(app as never).filter(
        (provider) => provider.options.xpub === this.options_.xpub
      )

      return mine.length === 1 ? mine[0].hookName : fallback
    } catch {
      return fallback
    }
  }

  /**
   * A new address for `fiatAmount`, quoted at the current rate. An address
   * whose transaction history shows it used is passed over, as the next unused
   * address of the account is the one handed out.
   */
  protected async newPayment_(
    key: string,
    sequenceNo: number,
    fiatAmount: number,
    currencyCode: string
  ): Promise<AddressRow> {
    const rate = await this.rate_(currencyCode)
    let window: LookAhead | undefined

    try {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        const index = await this.store.allocateIndex(this.xpub_.id)
        const address = deriveAddress(this.xpub_, index).address

        if (!window?.own.has(address) && !window?.read.has(address)) {
          window = await this.lookAhead_(index)
        }

        // Already handed out by this store (a counter set back): the index is spent.
        if (window.own.has(address)) {
          continue
        }

        // An address the wallet already used is passed over; the index stays spent.
        // An address no service could answer for is handed out: outputs older
        // than the address are never counted.
        if (window.answers.get(address)?.used) {
          continue
        }

        const now = Date.now()
        const lockedUntil = now + this.priceLockSeconds * 1000
        const row: AddressRow = {
          id: address,
          xpub_id: this.xpub_.id,
          derivation_index: index,
          idempotency_key: key,
          sequence_no: sequenceNo,
          session_id: null,
          issued_at: now,
          issued_height: await this.cachedTip_(now),
          fiat_amount: fiatAmount,
          currency_code: currencyCode.toLowerCase(),
          bsv_price: rate.price,
          price_source: rate.source,
          price_time: rate.time,
          expected_satoshis: dueSatoshis(fiatAmount, rate.price),
          price_locked_until: lockedUntil,
          quote_version: 0,
          status: "new",
          settled_at: null,
          canceled_at: null,
          captured_at: null,
          paid_satoshis: 0,
          paid_fiat: 0,
          confirmations: 0,
          txid: null,
          next_check_at: now,
          watch_until: lockedUntil + this.settings_.watchDays * DAY_MS,
          last_checked_at: null,
          observed_seq: 0,
          applied_seq: 0,
          last_emitted_at: null,
          observed_at: null,
          requote_pending: false,
        }
        let inserted: boolean

        try {
          inserted = await this.store.insertAddress(row)
        } catch (error) {
          // Two requests for one session raced: the first one's address stands.
          const winner = await this.store.findByKeyAndSequence(key, sequenceNo)

          if (winner) {
            return winner
          }

          throw error
        }

        if (inserted) {
          return row
        }
      }

      this.logger_.error("BSV could not start: no unused address was found")
    } catch (error) {
      this.logger_.error(`BSV could not start: ${error instanceof Error ? error.message : String(error)}`)
    }

    throw new MedusaError(
      MedusaError.Types.UNEXPECTED_STATE,
      "The payment service is not available. Please try again shortly."
    )
  }

  /**
   * The addresses from `index` on, with those this store already handed out
   * and what the data services' transaction history says about the others.
   * One bulk call covers them where the service allows it.
   */
  protected async lookAhead_(index: number): Promise<LookAhead> {
    const list: string[] = []

    for (let next = index; next < index + LOOK_AHEAD && next < MAX_INDEX; next += 1) {
      list.push(deriveAddress(this.xpub_, next).address)
    }

    const own = new Set((await this.store.listAddresses(list)).map((row) => row.id))
    const ask = list.filter((address) => !own.has(address))
    const answers = ask.length ? await this.reader.addressHistory(ask) : new Map<string, HistoryAnswer>()
    // The reading stops at the first address with no history: those after it were not read.
    const read = new Set<string>()

    for (const address of ask) {
      read.add(address)

      if (answers.get(address)?.used === false) {
        break
      }
    }

    return { own, read, answers }
  }

  /**
   * Whether a data service, asked now, answers that nothing was paid to the
   * address, so that a new price takes nothing from a customer who paid at
   * the old one. The check job may not have read the last seconds yet. A
   * payment that is found, or no complete answer, keeps the old price: it
   * still counts, and the next request asks again.
   */
  protected async nothingPaid_(row: AddressRow): Promise<boolean> {
    // No job calls beginRun on this reader, so every check starts with the
    // services that are not cooling down.
    this.reader.beginRun()

    const seen = (
      await this.reader.readAddresses([{ address: row.id, script: scriptForAddress(row.id) }])
    ).get(row.id)
    const recorded = await this.store.listOutputs([row.id])
    const kinds = new Map(recorded.map((output) => [output.id, output.kind]))
    const paid =
      recorded.some((output) => output.kind === "counted") ||
      seen?.outputs.some(
        (output) =>
          (kinds.get(`${output.txid}:${output.vout}`) ?? kindFor(row, output.height)) !==
          "before_issue"
      )

    return !paid && Boolean(seen?.complete)
  }

  /**
   * The old price stays on the customer's screen: what was or will be paid at
   * it must be found, also when the address was no longer read. It comes
   * first at the next run and is watched as long as after a new price.
   */
  private async keepWatching_(row: AddressRow): Promise<void> {
    await this.store.updateAddress(
      row.id,
      {
        next_check_at: 0,
        watch_until: Math.max(row.watch_until, Date.now() + this.settings_.watchDays * DAY_MS),
      },
      { status: "new" }
    )
  }

  /** Re-quotes an address at the current rate; the address stays. */
  protected async quotePayment_(
    row: AddressRow,
    fiatAmount: number,
    currencyCode: string
  ): Promise<void> {
    const rate = await this.rate_(currencyCode)
    const now = Date.now()
    const lockedUntil = now + this.priceLockSeconds * 1000

    await this.store.updateAddress(
      row.id,
      {
        fiat_amount: fiatAmount,
        currency_code: currencyCode.toLowerCase(),
        bsv_price: rate.price,
        price_source: rate.source,
        price_time: rate.time,
        expected_satoshis: dueSatoshis(fiatAmount, rate.price),
        price_locked_until: lockedUntil,
        quote_version: row.quote_version + 1,
        next_check_at: now,
        watch_until: Math.max(row.watch_until, lockedUntil + this.settings_.watchDays * DAY_MS),
      },
      // Not when a payment was recorded meanwhile.
      { quoteVersion: row.quote_version, status: "new" }
    )
  }

  protected async rate_(currencyCode: string) {
    try {
      return await this.rates.getRate(currencyCode)
    } catch (error) {
      if (error instanceof PriceUnavailableError) {
        this.logger_.error(`BSV could not start: ${error.message}`)
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, error.message)
      }

      throw error
    }
  }

  private async cachedTip_(now: number): Promise<number | null> {
    const tip = await this.store.getWindow(tipWindowId(this.xpub_.id))

    if (!tip?.value) {
      return null
    }

    const [height, at] = tip.value.split(":").map(Number)

    return Number.isFinite(height) && now - at < TIP_MAX_AGE_MS ? height : null
  }

  /** The session data, rebuilt from the tables. */
  protected async sessionData_(
    key: string
  ): Promise<{
    data: BsvPaymentData
    rows: AddressRow[]
    /** The address the session data describes. */
    active: AddressRow
    outputs: OutputRow[]
    /** Satoshis counted on the active address. */
    counted: number
  }> {
    const rows = await this.store.listByKey(key)

    if (!rows.length) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "The payment session is missing the BSV address it was initiated with"
      )
    }

    const own = new Set(rows.map((row) => row.id))
    const outputs = await this.store.listOutputs([...own])
    const payments = rows.map((row) =>
      this.toPayment_(row)
    )
    const active = activeRow(rows, this.settings_)
    const activePayment = payments[rows.indexOf(active)]
    const fiatAmount = totalFiat(rows.slice(0, rows.indexOf(active)), active)
    const bsv = satoshisToBsvString(active.expected_satoshis)
    const data: BsvPaymentData = {
      session_id: active.idempotency_key ?? undefined,
      fiat_amount: fiatAmount,
      currency_code: active.currency_code,
      payments,
      paid_fiat: sumPaidFiat(rows, active.currency_code),

      address: active.id,
      amount_bsv: bsv,
      payment_uri: `bitcoin:${active.id}?sv&amount=${bsv}`,
      expected_fiat: active.fiat_amount,
      expected_satoshis: active.expected_satoshis,
      bsv_price: active.bsv_price,
      price_locked_until: active.price_locked_until,
      payment_status: activePayment.payment_status,
      confirmations: active.confirmations,
      required_confirmations: this.requiredConfirmations,
      paid_satoshis: active.paid_satoshis,
      seen_satoshis: 0,
      txid: active.txid,

      underpaid: false,
      overpaid: rows.some((row) => isOverInSession(row, rows, this.settings_)),
      invalid: false,
      credits: this.credits_(rows),

      captured_at: active.captured_at,
      canceled_at: active.canceled_at,
    }

    // A shortfall the customer has since topped up no longer counts.
    data.underpaid = !this.isPaid_(data) && rows.some((row) => isShort(row, this.settings_))

    const counted = outputs
      .filter((output) => output.address === active.id && output.kind === "counted")
      .reduce((sum, output) => sum + output.satoshis, 0)

    data.seen_satoshis = counted

    return { data, rows, active, outputs, counted }
  }

  /**
   * CoinGecko's API terms ask for its credit wherever its price is used. No
   * other credit is shown.
   */
  private credits_(rows: AddressRow[]): string[] {
    return rows.some((row) => row.price_source === "coingecko") ? ["Powered by CoinGecko"] : []
  }

  protected toPayment_(row: AddressRow): BsvPayment {
    return {
      address: row.id,
      expected_fiat: row.fiat_amount,
      expected_satoshis: row.expected_satoshis,
      bsv_price: row.bsv_price,
      price_locked_until: row.price_locked_until,
      payment_status:
        row.status === "settled"
          ? BsvPaymentStatus.SETTLED
          : row.status === "in_progress"
            ? BsvPaymentStatus.IN_PROGRESS
            : BsvPaymentStatus.NEW,
      confirmations: row.confirmations,
      paid_satoshis: row.paid_satoshis,
      paid_fiat: row.paid_fiat,
      txid: row.txid,
    }
  }

  /**
   * The order is paid once one address settled with the satoshis it was
   * quoted for, less `paymentTolerance`: each address is quoted for whatever
   * the earlier ones left outstanding. Paid is judged in satoshis only, on
   * the exact amount due.
   */
  protected isPaid_(data: BsvPaymentData): boolean {
    return data.payments.some(
      (payment) =>
        payment.payment_status === BsvPaymentStatus.SETTLED &&
        payment.paid_satoshis >=
          minimumAcceptedSatoshis(payment.expected_satoshis, this.underpaymentTolerance)
    )
  }

  /**
   * Maps the session onto a payment session status: only a first address
   * with nothing seen stays pending. Any
   * payment seen places the order with payment status Awaiting, and anything
   * short of a settled payment stays in `pending_authorization`: the customer
   * may still send the remainder, and a settled shortfall gets a new address
   * for it.
   */
  protected getStatusFor_(data: BsvPaymentData): PaymentSessionStatus {
    if (data.canceled_at) {
      return PaymentSessionStatus.CANCELED
    }

    if (this.isPaid_(data)) {
      return PaymentSessionStatus.CAPTURED
    }

    const active = data.payments[data.payments.length - 1]

    if (data.payments.length === 1 && active.payment_status === BsvPaymentStatus.NEW) {
      return PaymentSessionStatus.PENDING
    }

    return PaymentSessionStatus.PENDING_AUTHORIZATION
  }

  /**
   * The payment session id, from the data this provider returned for the
   * session. When the payment is initiated the data is empty, and Medusa
   * passes the session id as the idempotency key (`initiating`).
   */
  protected sessionKey_(input: SessionInput, initiating?: string | null): string | undefined {
    const key = initiating ?? input.data?.session_id

    return typeof key === "string" && key ? key : undefined
  }

  protected requireKey_(input: SessionInput): string {
    const key = this.sessionKey_(input)

    if (!key) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "The payment session is missing the BSV address it was initiated with"
      )
    }

    return key
  }
}

function sumPaidFiat(rows: AddressRow[], currencyCode: string): number {
  return roundFiat(rows.reduce((total, row) => total + row.paid_fiat, 0), currencyCode)
}

/** The log line and the alert for money that reached a payment session that was deleted. */
function deletedPaidSession(sessionId: string): string {
  return `The Medusa checkout session for this payment no longer exists (BSV payment session ${sessionId}). Funds were received for it, but no Medusa order is confirmed. Review the payment before you contact the customer.`
}

export default BsvBase
