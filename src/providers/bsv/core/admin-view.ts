import { AddressRow, BsvStore, OutputRow } from "../../../modules/bsv-payment/store"
import {
  BsvAdminPayment,
  BsvAdminSession,
  BsvOutputRef,
  BsvPaymentData,
  BsvPaymentStatus,
} from "../types"
import { minimumAcceptedSatoshis } from "../utils/amounts"
import { dueFiat, isOver, isShort, outputConfirmations, tipWindowId } from "./ledger"
import { bsvProviders, Settings, settingsFor } from "./settings"

const BSV_PROVIDER_PREFIX = "pp_bsv_"

/** A payment session of an order, as Medusa's payment module holds it. */
export interface OrderSession {
  provider_id: string
  data?: Record<string, unknown> | null
}

/** The settings of the provider a payment session or an address belongs to. */
export type SettingsOf = (providerId: string | undefined) => Settings

/** The settings a provider runs with when none can be found. */
export const defaultSettings: SettingsOf = () => settingsFor({ xpub: "" })

/** The settings of each configured BSV provider, by its id in Medusa (`pp_bsv_<id>`). */
export function providerSettings(container: Parameters<typeof bsvProviders>[0]): SettingsOf {
  const providers = bsvProviders(container)

  return (providerId) => {
    const found = providers.find((provider) => `pp_${provider.hookName}` === providerId)

    return found ? settingsFor(found.options) : defaultSettings(providerId)
  }
}

/**
 * The status names Admin shows, the same on the order page and in the BSV
 * payments list.
 */
export const STATUS = {
  pending: "Pending",
  confirming: "Confirming",
  complete: "Complete",
  cancelled: "Cancelled",
} as const

/** The badges Admin shows, the same on the order page and in the BSV payments list. */
export const BADGE = {
  underpaid: "Underpaid",
  overpaid: "Overpaid",
  paidLate: "Paid late",
  paidPartial: "Paid partial",
  multiplePayments: "Multiple payments",
  invalid: "Invalid",
  testnet: "TN",
} as const

/**
 * What the order page in Admin shows for the BSV payment sessions of an
 * order. The totals and flags come from the data the provider keeps on each
 * session; the lists of outputs are read from the plugin's tables, because
 * they are not part of the session data a storefront sees. A session the
 * customer never paid into is left out.
 */
export async function adminOrderView(
  store: BsvStore,
  sessions: OrderSession[],
  settingsOf: SettingsOf = defaultSettings
): Promise<BsvAdminSession[]> {
  const view: BsvAdminSession[] = []

  for (const session of sessions) {
    const data = session.data as Partial<BsvPaymentData> | null | undefined

    if (!session.provider_id.startsWith(BSV_PROVIDER_PREFIX) || !data?.session_id) {
      continue
    }

    const rows = await store.listByKey(data.session_id)

    if (!rows.length) {
      continue
    }

    const settings = settingsOf(session.provider_id)
    const outputs = await store.listOutputs(rows.map((row) => row.id))
    const payments: BsvAdminPayment[] = []

    for (const row of rows) {
      payments.push(await viewOf(store, row, outputs, settings))
    }

    const touched = payments.some(
      (payment) =>
        payment.payment_status !== BsvPaymentStatus.NEW ||
        payment.outputs.length > 0 ||
        payment.late.length > 0 ||
        payment.extra.length > 0
    )

    if (!touched) {
      continue
    }

    view.push({
      session_id: data.session_id,
      fiat_amount: data.fiat_amount ?? 0,
      currency_code: data.currency_code ?? rows[rows.length - 1].currency_code,
      paid_fiat: data.paid_fiat ?? 0,
      due_fiat: dueFiat(data.fiat_amount ?? 0, rows),
      required_confirmations: data.required_confirmations ?? 0,
      underpaid: Boolean(data.underpaid),
      overpaid: Boolean(data.overpaid),
      failed_to_confirm: payments.some((payment) => payment.failed_to_confirm),
      payments,
    })
  }

  return view
}

/** One address as Admin shows it, with the stored tip of its key and the flag of its alert. */
export async function viewOf(
  store: BsvStore,
  row: AddressRow,
  outputs: OutputRow[],
  settings: Settings
): Promise<BsvAdminPayment> {
  const tipRow = await store.getWindow(tipWindowId(row.xpub_id))
  const tip = tipRow?.value ? Number(tipRow.value.split(":")[0]) : null
  const failedToConfirm = await store.hasAlert(`failed_to_confirm:${row.id}:`)

  return paymentView(row, outputs, tip, { settings, failedToConfirm })
}

/** The network of an address: test network addresses start with `m` or `n`. */
export function networkOf(address: string): "main" | "test" {
  return address.startsWith("m") || address.startsWith("n") ? "test" : "main"
}

/**
 * One address with every output it received, counted and set aside. Coins
 * that were on the chain before the address was handed out stay out.
 */
export function paymentView(
  row: AddressRow,
  outputs: OutputRow[],
  tip: number | null,
  options: { settings: Settings; failedToConfirm: boolean }
): BsvAdminPayment {
  const own = outputs.filter((output) => output.address === row.id)
  const counted = own.filter((output) => output.kind === "counted")
  const setAside = own.filter((output) => output.kind === "late")
  const canceled = row.status === "canceled" || Boolean(row.canceled_at)
  const received = [...counted, ...setAside].reduce((sum, output) => sum + output.satoshis, 0)
  const minimum = minimumAcceptedSatoshis(row.expected_satoshis, options.settings.underpaymentTolerance)
  // An address the counted money had already paid in full is not Paid late
  // when it was canceled: money after it is an extra payment.
  const paidBefore = counted.reduce((sum, output) => sum + output.satoshis, 0) >= minimum
  const lateMoney = canceled && !paidBefore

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
    canceled,
    failed_to_confirm: options.failedToConfirm,
    monitoring_until: row.price_locked_until + options.settings.monitoringMinutes * 60_000,
    network: networkOf(row.id),
    outputs: counted.map((output) => ref(output, tip)),
    late: lateMoney ? setAside.map((output) => ref(output, tip)) : [],
    late_full: lateMoney && setAside.length > 0 && received >= minimum,
    extra: lateMoney ? [] : setAside.map((output) => ref(output, tip)),
  }
}

/** The status of one address in the BSV payments list, by the order page's names. */
export function statusOf(row: AddressRow, payment: BsvAdminPayment): string {
  if (payment.canceled) {
    return STATUS.cancelled
  }

  if (row.status === "settled") {
    return STATUS.complete
  }

  if (row.status === "in_progress") {
    return payment.failed_to_confirm ? BADGE.invalid : STATUS.confirming
  }

  return STATUS.pending
}

/**
 * Whether the order page shows Underpaid for a payment session, from all of
 * its addresses in order: the provider's own rule (a settled address came up
 * short and the session is not paid), and not while a payment is confirming.
 */
export function sessionUnderpaid(rows: AddressRow[], settings: Settings): boolean {
  const active = rows[rows.length - 1]

  if (!active || active.status === "in_progress") {
    return false
  }

  return !sessionPaid(rows, settings) && rows.some((row) => isShort(row, settings))
}

/**
 * The session is paid once its last address settled with the satoshis it was
 * quoted for, less `paymentTolerance`, as the provider judges it.
 */
function sessionPaid(rows: AddressRow[], settings: Settings): boolean {
  const active = rows[rows.length - 1]

  return (
    active.status === "settled" &&
    active.paid_satoshis >=
      minimumAcceptedSatoshis(active.expected_satoshis, settings.underpaymentTolerance)
  )
}

/**
 * The badges of one address in the BSV payments list. `session` holds every
 * address of its payment session, in order, so that Underpaid follows the
 * order page: it marks the short addresses of a session that is underpaid.
 */
export function badgesOf(
  row: AddressRow,
  payment: BsvAdminPayment,
  settings: Settings,
  session: AddressRow[] = [row]
): string[] {
  const badges: string[] = []

  if (isShort(row, settings) && sessionUnderpaid(session, settings)) {
    badges.push(BADGE.underpaid)
  }

  if (isOver(row, settings)) {
    badges.push(BADGE.overpaid)
  }

  if (payment.late.length) {
    badges.push(payment.late_full ? BADGE.paidLate : BADGE.paidPartial)
  }

  if (payment.extra.length) {
    badges.push(BADGE.multiplePayments)
  }

  if (payment.failed_to_confirm && row.status !== "in_progress") {
    badges.push(BADGE.invalid)
  }

  if (payment.network === "test") {
    badges.push(BADGE.testnet)
  }

  return badges
}

function ref(output: OutputRow, tip: number | null): BsvOutputRef {
  return {
    txid: output.txid,
    vout: output.vout,
    satoshis: output.satoshis,
    confirmations: outputConfirmations(output.block_height, tip),
  }
}
