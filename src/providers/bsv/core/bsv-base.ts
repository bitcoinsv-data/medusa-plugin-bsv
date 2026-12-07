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
  BsvOutputRef,
  BsvPayment,
  BsvPaymentData,
  BsvPaymentStatus,
  ChainProviderName,
  PaymentProviderKeys,
} from "../types"
import {
  deriveAddress,
  fiatToSatoshis,
  GAP_LIMIT,
  isMainnetP2pkhAddress,
  minimumAcceptedSatoshis,
  ParsedXpub,
  parseXpub,
  satoshisToBsvString,
} from "../utils"
import { ChainReader, HistoryAnswer } from "../utils/chain/reader"
import { DEFAULT_PRICE_PROVIDERS, PriceUnavailableError, RateClient } from "../utils/rates"
import { IDLE_CHECK_MS } from "./checker"
import { isOver, isShort, outputConfirmations, roundFiat } from "./ledger"
import { raiseAlert } from "./alerts"
import { appContainer, bindContainer, sharedStore } from "./runtime"
import { bsvProviders, deprecationWarning, Settings, settingsFor, validateOptions, watchDaysWarning } from "./settings"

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
/** Addresses with transactions an account may skip, as many as a wallet scans past. */
const MAX_SKIPPED = GAP_LIMIT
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

/** An address skipped at issuance, and the service whose history showed it used. */
interface Skip {
  index: number
  address: string
  operator: ChainProviderName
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

  static validateOptions(options: BsvOptions): void {
    validateOptions(options)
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

    const shortWatch = watchDaysWarning(options)

    if (shortWatch) {
      this.logger_.warn(shortWatch)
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
        `BSV cannot be priced in ${currency_code.toUpperCase()}. Use a region in ${this.rates.currencies.join(", ")}.`
      )
    }

    const fiatAmount = roundFiat(new BigNumber(amount).numeric, currency_code)

    if (!(fiatAmount > 0)) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "A BSV payment needs an order total above zero"
      )
    }

    // Only here is the idempotency key the payment session id. Later calls
    // carry the id of a capture, a refund or a payment instead, so they read
    // the session id from the data this provider returned.
    const key = this.sessionKey_({ data }, context?.idempotency_key)

    if (!key) {
      throw new MedusaError(
        MedusaError.Types.UNEXPECTED_STATE,
        "The BSV payment needs the payment session id, which was not passed"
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
   *   the price lock has expired or the order total changed. The address stays.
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
    const loaded = await this.sessionData_(key, data)
    const rows = loaded.rows
    const active = rows[rows.length - 1]
    const fiatAmount = roundFiat(new BigNumber(amount).numeric, currency_code)
    const totalChanged =
      fiatAmount !== loaded.data.fiat_amount ||
      currency_code.toLowerCase() !== active.currency_code.toLowerCase()
    const outstanding = roundFiat(
      fiatAmount - sumPaidFiat(rows, currency_code),
      currency_code
    )

    if (active.status === "new" && !active.canceled_at && !active.requote_pending) {
      const quoteExpired = active.price_locked_until <= Date.now()

      if ((totalChanged || quoteExpired) && outstanding > 0) {
        await this.quotePayment_(active, outstanding, currency_code)
      }
    } else if (
      active.status === "settled" &&
      isShort(active, this.settings_) &&
      outstanding > 0
    ) {
      await this.newPayment_(key, active.sequence_no + 1, outstanding, currency_code)
    }

    const rebuilt = await this.sessionData_(key, data)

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
      const active = rows[rows.length - 1]

      if (active && active.status !== "settled") {
        await this.store.updateAddress(active.id, { next_check_at: Date.now() })
      }
    }

    return await this.getPaymentStatus(input)
  }

  async getPaymentStatus(input: GetPaymentStatusInput): Promise<GetPaymentStatusOutput> {
    const { data } = await this.sessionData_(this.requireKey_(input), input.data)

    return { data, status: this.getStatusFor_(data) }
  }

  async retrievePayment(input: RetrievePaymentInput): Promise<RetrievePaymentOutput> {
    const { data } = await this.sessionData_(this.requireKey_(input), input.data)

    return { data }
  }

  /**
   * BSV arrives in the merchant's wallet directly, so there is nothing to
   * settle with a provider. Capturing records that the settled payments cover
   * the order.
   */
  async capturePayment(input: CapturePaymentInput): Promise<CapturePaymentOutput> {
    const key = this.requireKey_(input)
    const { data, rows } = await this.sessionData_(key, input.data)

    if (!this.isPaid_(data)) {
      throw new MedusaError(
        MedusaError.Types.NOT_ALLOWED,
        `Cannot capture ${data.address}: ${data.paid_fiat} of ${data.fiat_amount} ${data.currency_code} settled`
      )
    }

    const active = rows[rows.length - 1]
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
   * does not return the money. Such an address keeps being watched.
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
            message: `A payment was already received for a payment session that was removed; reconcile it. Address ${row.id}, transaction ${row.txid}, ${row.paid_satoshis} satoshis.`,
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
            message: `A payment was already received for a payment session that was removed; reconcile it. Address ${row.id}, transaction ${output.txid}, ${output.satoshis} satoshis.`,
          })
        }

        continue
      }

      await this.store.updateAddress(row.id, {
        canceled_at: now,
        status: "canceled",
        // Watched at the idle pace for the rest of the watch window.
        next_check_at: now + IDLE_CHECK_MS,
        watch_until: Math.max(row.watch_until, now + this.settings_.watchDays * DAY_MS),
      })
    }

    const { data } = await this.sessionData_(key, input.data)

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

    if (!isMainnetP2pkhAddress(address)) {
      return { action: PaymentActions.NOT_SUPPORTED }
    }

    const row = await this.store.getAddress(address)

    if (!row || row.xpub_id !== this.xpub_.id) {
      this.logger_.warn(
        `Received a BSV payment event for ${address}, which is not an address of this store.`
      )
      return { action: PaymentActions.NOT_SUPPORTED }
    }

    const sessionId = await this.confirmSession_(row)

    if (!sessionId || !row.idempotency_key) {
      return { action: PaymentActions.NOT_SUPPORTED }
    }

    const { data: updated, rows } = await this.sessionData_(row.idempotency_key)

    // Only the action and the session id travel back to the payment module, so
    // what was seen is written to the session here. Without it, the
    // authorization that follows would read a session that has no record of
    // this payment.
    await this.persistSessionData_(sessionId, updated)

    const current = rows.find((item) => item.id === row.id) ?? row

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
   * The address-to-session link is trusted once exactly one open session
   * carries the address in the data this provider returned for it, and that
   * session is the one the address was handed out for.
   */
  protected async confirmSession_(row: AddressRow): Promise<string | undefined> {
    if (row.session_id) {
      return row.session_id
    }

    const sessions = await this.findSessionsByAddress_(row.id)

    if (sessions.length !== 1) {
      this.logger_.error(
        `BSV address ${row.id} is claimed by ${sessions.length} open payment sessions. Nothing was recorded for it.`
      )
      return undefined
    }

    if (row.idempotency_key && sessions[0].id !== row.idempotency_key) {
      this.logger_.error(
        `BSV address ${row.id} was handed out for another payment session than the one that carries it. Nothing was recorded for it.`
      )
      return undefined
    }

    await this.store.updateAddress(row.id, { session_id: sessions[0].id })

    return sessions[0].id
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

  protected async persistSessionData_(
    sessionId: string,
    data: BsvPaymentData
  ): Promise<void> {
    const paymentSessionService = (this.container as Record<string, any>)
      .paymentSessionService

    try {
      await paymentSessionService.update({ id: sessionId, data })
    } catch (error) {
      this.logger_.warn(
        `Could not record the BSV payment on payment session ${sessionId}: ${(error as Error).message}`
      )
    }
  }

  /** Raises a merchant alert: log, event and admin feed. Never throws. */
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

  /** A new address for `fiatAmount`, quoted at the current rate. */
  protected async newPayment_(
    key: string,
    sequenceNo: number,
    fiatAmount: number,
    currencyCode: string
  ): Promise<AddressRow> {
    const rate = await this.rate_(currencyCode)
    // Addresses skipped because their transaction history shows them used,
    // since the last second opinion.
    const used: Skip[] = []
    // Skipped addresses to record as used for the gap check, not yet written.
    let known: Skip[] = []
    let window: LookAhead | undefined

    try {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
        let index = await this.store.allocateIndex(this.xpub_.id)
        let address = deriveAddress(this.xpub_, index).address

        if (!window?.own.has(address) && !window?.read.has(address)) {
          window = await this.lookAhead_(index)
        }

        // Already handed out by this store (a counter set back): the index is spent.
        if (window.own.has(address)) {
          continue
        }

        // An address the wallet already used is skipped; the index stays spent.
        // An address no service could answer for is handed out: outputs older
        // than the address are never counted.
        const answer = window.answers.get(address)

        if (answer?.used) {
          const skip = { index, address, operator: answer.operator }

          used.push(skip)
          known.push(skip)
          this.logger_.warn(
            `BSV address at index ${index} already has transactions (${answer.operator}). Skipping it.`
          )

          if (used.length < MAX_SKIPPED) {
            continue
          }

          const opinion = await this.secondOpinion_(used)

          if (!opinion.handed) {
            throw new MedusaError(
              MedusaError.Types.NOT_ALLOWED,
              "The next 20 addresses of this account already have transactions. Paste the extended public key of an account that only this store uses."
            )
          }

          // A skip no other service confirmed is not recorded as used.
          known = known.filter(
            (item) => !used.includes(item) || opinion.confirmed.has(item.address)
          )
          index = opinion.handed.index
          address = opinion.handed.address
          used.length = 0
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
          expected_satoshis: fiatToSatoshis(fiatAmount, rate.price),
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
          last_watch_at: null,
          watch_done_at: null,
          missing_reads: 0,
          invalid_at: null,
        }

        // The skips of this issuance count as used in the gap check below.
        await this.recordSkips_(known)
        known = []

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
          await this.warnIfBeyondGap_(index)

          return row
        }
      }
    } finally {
      // When the issuance fails, the skips it made stay spent and are recorded too.
      await this.recordSkips_(known)
    }

    throw new MedusaError(
      MedusaError.Types.UNEXPECTED_STATE,
      "No new BSV address could be handed out. Please try again shortly."
    )
  }

  /** Records skipped addresses as used for the gap check. A failure is logged, not thrown. */
  protected async recordSkips_(skips: Skip[]): Promise<void> {
    if (!skips.length) {
      return
    }

    try {
      await this.store.recordSkipped(
        skips.map((skip) => ({
          id: skip.address,
          xpub_id: this.xpub_.id,
          derivation_index: skip.index,
          reported_by: skip.operator,
        }))
      )
    } catch (error) {
      this.logger_.error(
        `Could not record ${skips.length} skipped BSV addresses for the gap check: ${(error as Error).message}`
      )
    }
  }

  /**
   * BIP44: wallets stop scanning after 20 unused addresses in a row, and
   * "Wallet software should warn when the user is trying to exceed the gap
   * limit on an external chain by generating a new address." Logged once per
   * run of unused addresses, claimed in the database so a restart does not
   * repeat it. A failure is logged, never thrown: the address is already
   * handed out, and the next address of the run tries again.
   */
  protected async warnIfBeyondGap_(index: number): Promise<void> {
    try {
      const lastUsed = await this.store.lastUsedBelow(this.xpub_.id, index)
      const from = lastUsed === null ? 0 : lastUsed + 1

      if (index - from < GAP_LIMIT) {
        return
      }

      if (!(await this.store.claimGapWarning(this.xpub_.id, from))) {
        return
      }

      this.logger_.warn(
        `BSV address number ${index} was handed out, and the ${index - from} addresses before it (numbers ${from} to ${index - 1}) have no payment we know of. Wallets stop scanning after ${GAP_LIMIT} unused addresses, so raise your wallet's gap limit or rescan the account to see payments to address ${index} and later ones.`
      )
    } catch (error) {
      this.logger_.error(
        `The gap check for BSV address number ${index} failed: ${(error as Error).message}`
      )
    }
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
   * Before a payment is refused, another data service must also list
   * transactions for every skipped address. Returns the first skipped address
   * no other service shows as used, which is handed out instead: one
   * service's answer can never refuse payments. Also returns the skipped
   * addresses another service confirmed.
   */
  protected async secondOpinion_(
    used: Skip[]
  ): Promise<{ handed?: { index: number; address: string }; confirmed: Set<string> }> {
    const first = [...new Set(used.map((item) => item.operator))]
    const answers = await this.reader.addressHistory(
      used.map((item) => item.address),
      { notFrom: first }
    )
    const confirmed = new Set(
      used.filter((item) => answers.get(item.address)?.used === true).map((item) => item.address)
    )
    const handed = used.find((item) => !confirmed.has(item.address))

    if (handed) {
      this.logger_.warn(
        `${first.join(" and ")} listed transactions for the next 20 BSV addresses, but no other data service confirmed it for the address at index ${handed.index}. That address is handed out.`
      )
    }

    return { handed, confirmed }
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
        expected_satoshis: fiatToSatoshis(fiatAmount, rate.price),
        price_locked_until: lockedUntil,
        quote_version: row.quote_version + 1,
        next_check_at: now,
        watch_until: Math.max(row.watch_until, lockedUntil + this.settings_.watchDays * DAY_MS),
      },
      { quoteVersion: row.quote_version, notSettled: true }
    )
  }

  protected async rate_(currencyCode: string) {
    try {
      return await this.rates.getRate(currencyCode)
    } catch (error) {
      if (error instanceof PriceUnavailableError) {
        throw new MedusaError(MedusaError.Types.UNEXPECTED_STATE, error.message)
      }

      throw error
    }
  }

  private async cachedTip_(now: number): Promise<number | null> {
    const tip = await this.store.getWindow("tip")

    if (!tip?.value) {
      return null
    }

    const [height, at] = tip.value.split(":").map(Number)

    return Number.isFinite(height) && now - at < TIP_MAX_AGE_MS ? height : null
  }

  /**
   * The session data, rebuilt from the tables. `claimed` is the data the
   * caller holds: an address in it that belongs to another session is listed
   * as rejected and logged, and never counted.
   */
  protected async sessionData_(
    key: string,
    claimed?: Record<string, unknown>
  ): Promise<{ data: BsvPaymentData; rows: AddressRow[]; outputs: OutputRow[] }> {
    const rows = await this.store.listByKey(key)

    if (!rows.length) {
      throw new MedusaError(
        MedusaError.Types.INVALID_DATA,
        "The payment session is missing the BSV address it was initiated with"
      )
    }

    const own = new Set(rows.map((row) => row.id))
    const outputs = await this.store.listOutputs([...own])
    const tipRow = await this.store.getWindow("tip")
    const tip = tipRow?.value ? Number(tipRow.value.split(":")[0]) : null
    const rejected = await this.rejectedFor_(key, claimed, own, tip)
    const payments = rows.map((row) =>
      this.toPayment_(row, outputs.filter((output) => output.address === row.id), tip)
    )
    const active = rows[rows.length - 1]
    const activePayment = payments[payments.length - 1]
    const settledRows = rows.filter((row) => row.status === "settled")
    const fiatAmount = roundFiat(
      rows.slice(0, -1).reduce((sum, row) => sum + row.paid_fiat, 0) + active.fiat_amount,
      active.currency_code
    )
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
      price_source: active.price_source ?? undefined,
      price_locked_until: active.price_locked_until,
      payment_status: activePayment.payment_status,
      confirmations: active.confirmations,
      required_confirmations: this.requiredConfirmations,
      paid_satoshis: active.paid_satoshis,
      txid: active.txid,

      underpaid: false,
      overpaid: settledRows.some((row) => isOver(row, this.settings_)),
      invalid: rows.some((row) => Boolean(row.invalid_at)),
      late_outputs: payments.flatMap((payment) => payment.late_outputs ?? []),
      rejected_outputs: rejected,
      credits: this.credits_(),

      captured_at: active.captured_at,
      canceled_at: active.canceled_at,
    }

    // A shortfall the customer has since topped up, or one too small to quote
    // again, no longer counts.
    data.underpaid =
      !this.isPaid_(data) && settledRows.some((row) => isShort(row, this.settings_))

    return { data, rows, outputs }
  }

  private async rejectedFor_(
    key: string,
    claimed: Record<string, unknown> | undefined,
    own: Set<string>,
    tip: number | null
  ): Promise<BsvOutputRef[]> {
    const mentioned = new Set<string>()

    if (typeof claimed?.address === "string") {
      mentioned.add(claimed.address)
    }

    for (const payment of (claimed?.payments as { address?: string }[] | undefined) ?? []) {
      if (payment?.address) {
        mentioned.add(payment.address)
      }
    }

    const foreign = [...mentioned].filter((address) => !own.has(address))

    if (!foreign.length) {
      return []
    }

    const rows = (await this.store.listAddresses(foreign)).filter(
      (row) => row.idempotency_key !== key
    )

    if (!rows.length) {
      return []
    }

    const outputs = await this.store.listOutputs(rows.map((row) => row.id))

    this.logger_.error(
      `Payment session ${key} carries BSV addresses that were handed out for another session. Their outputs were not counted.`
    )

    return outputs.map((output) => ref(output, tip))
  }

  /**
   * WhatsOnChain asks for a credit when it is used without a key, for the
   * chain data and for the price alike.
   */
  private credits_(): string[] {
    const keyless = (list: (string | { name: string; apiKey?: string })[] | undefined) =>
      (list ?? ["whatsonchain"]).some((item) => {
        const config = typeof item === "string" ? { name: item } : item

        return config.name === "whatsonchain" && !config.apiKey
      })
    const prices = this.options_.priceProviders ?? DEFAULT_PRICE_PROVIDERS

    return keyless(this.options_.chainProviders) || keyless(prices as never)
      ? ["Powered by WhatsOnChain"]
      : []
  }

  protected toPayment_(row: AddressRow, outputs: OutputRow[], tip: number | null): BsvPayment {
    const counted = outputs.filter((output) => output.kind === "counted")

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
      canceled: Boolean(row.canceled_at),
      invalid: Boolean(row.invalid_at),
      outputs: counted.map((output) => ref(output, tip)),
      late_outputs: outputs
        .filter((output) => output.kind === "late" || output.kind === "before_issue")
        .map((output) => ref(output, tip)),
      rejected_outputs: outputs
        .filter((output) => output.kind === "rejected")
        .map((output) => ref(output, tip)),
    }
  }

  /**
   * The order is paid once the last address settled in full: each address is
   * quoted for whatever the earlier ones left outstanding. A shortfall that
   * rounds away in the order currency also counts as paid, because no
   * remainder could be quoted for it.
   */
  protected isPaid_(data: BsvPaymentData): boolean {
    const active = data.payments[data.payments.length - 1]

    return (
      active.payment_status === BsvPaymentStatus.SETTLED &&
      (active.paid_satoshis >=
        minimumAcceptedSatoshis(active.expected_satoshis, this.underpaymentTolerance) ||
        data.paid_fiat >= data.fiat_amount)
    )
  }

  /**
   * Maps the session onto a payment session status. A first address only
   * asks Medusa to place the order once what was counted on it reaches the
   * quote, so a stray few satoshis cannot reserve stock. Anything short of a
   * settled payment after that stays in `pending_authorization`: the customer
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

    if (data.payments.length === 1) {
      if (active.payment_status === BsvPaymentStatus.NEW) {
        return PaymentSessionStatus.PENDING
      }

      if (active.payment_status === BsvPaymentStatus.IN_PROGRESS) {
        const counted = (active.outputs ?? []).reduce((sum, output) => sum + output.satoshis, 0)

        return counted >=
          minimumAcceptedSatoshis(active.expected_satoshis, this.underpaymentTolerance)
          ? PaymentSessionStatus.PENDING_AUTHORIZATION
          : PaymentSessionStatus.PENDING
      }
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

function ref(output: OutputRow, tip: number | null): BsvOutputRef {
  return {
    txid: output.txid,
    vout: output.vout,
    satoshis: output.satoshis,
    confirmations: outputConfirmations(output.block_height, tip),
  }
}

export default BsvBase
