/*
 * The paging, the limit of 1 to 100 rows (20 by default), the search text
 * cut to 100 characters and matched with ILIKE, newest first, follow the
 * payments list of MakePay for Medusa, under this notice:
 *
 * MIT License
 *
 * Copyright (c) MakeCrypto
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

import { AddressRow, BsvStore, ReceivedRow, ReceivedStatus } from "../../../modules/bsv-payment/store"
import { satoshisToBsvString } from "../utils/amounts"
import { BADGE, badgesOf, SettingsOf, statusOf, viewOf } from "./admin-view"
import { orderLinks, sessionsOfOrder } from "./alerts"
import { roundFiat } from "./ledger"
import { AppContainer } from "./runtime"

/** The status filters of the list: each received status, and Unusual. */
export type ListStatus = ReceivedStatus | "unusual"

export interface ListQuery {
  q?: unknown
  status?: unknown
  offset?: unknown
  limit?: unknown
}

/** One row of the BSV payments list in Admin: one address that received money. */
export interface BsvListPayment {
  address: string
  session_id: string | null
  txid: string | null
  order_id: string | null
  order_display_id: number | null
  currency_code: string
  /** What the address received, in the order currency, at the rate it was quoted at. */
  amount: number
  amount_bsv: string
  status: string
  badges: string[]
  updated_at: number
}

export interface ListResult {
  payments: BsvListPayment[]
  count: number
  limit: number
  offset: number
}

const STATUSES: ListStatus[] = ["all", "complete", "pending", "cancelled", "unusual"]

/**
 * The BSV payments list: every address that received money, newest first.
 * The status filters and the search on the plugin's own columns are run in
 * the database, a page at a time. An order number (digits, with or without
 * `#`) also finds the addresses of that order's payment sessions. Unusual
 * keeps the rows with a badge other than TN, the rows shown as Invalid, and
 * the rows with money and no order, which needs every matching row read.
 */
export async function listPayments(
  app: AppContainer,
  store: BsvStore,
  settingsOf: SettingsOf,
  query: ListQuery
): Promise<ListResult> {
  const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 100)
  const offset = Math.max(Number(query.offset) || 0, 0)
  const status = STATUSES.includes(query.status as ListStatus) ? (query.status as ListStatus) : "all"
  const q = typeof query.q === "string" ? query.q.trim().slice(0, 100) : ""
  const number = /^#?(\d+)$/.exec(q)
  const sessionIds = number ? await sessionsOfOrder(app, Number(number[1])) : []
  const filter = { q: q || undefined, sessionIds }

  if (status === "unusual") {
    const rows = await store.listReceivedAddresses({ ...filter, status: "all" })
    const all = await describe(app, store, settingsOf, rows)
    // A payment that failed to confirm shows Invalid as its status, not as a badge.
    const kept = all.filter(
      (payment) =>
        !payment.order_id ||
        payment.status === BADGE.invalid ||
        payment.badges.some((badge) => badge !== BADGE.testnet)
    )

    return { payments: kept.slice(offset, offset + limit), count: kept.length, limit, offset }
  }

  const [rows, count] = await Promise.all([
    store.listReceivedAddresses({ ...filter, status, offset, limit }),
    store.countReceivedAddresses({ ...filter, status }),
  ])

  return { payments: await describe(app, store, settingsOf, rows), count, limit, offset }
}

/** The columns of each row: its outputs, status, badges and order. */
async function describe(
  app: AppContainer,
  store: BsvStore,
  settingsOf: SettingsOf,
  rows: ReceivedRow[]
): Promise<BsvListPayment[]> {
  if (!rows.length) {
    return []
  }

  const outputs = await store.listOutputs(rows.map((row) => row.id))
  const sessionOf = (row: ReceivedRow) => row.session_id ?? row.idempotency_key
  // A failed order lookup reaches the route, as Medusa's own admin routes let
  // a query error reach Medusa's error handler.
  const orders = await orderLinks(
    app,
    rows.map(sessionOf).filter((id): id is string => Boolean(id))
  )
  const issuers = new Map<string, string | undefined>()
  const sessions = new Map<string, AddressRow[]>()
  const list: BsvListPayment[] = []

  for (const row of rows) {
    if (!issuers.has(row.xpub_id)) {
      const issuer = await store.getWindow(`issuer:${row.xpub_id}`)

      issuers.set(row.xpub_id, issuer?.value ? `pp_${issuer.value}` : undefined)
    }

    // Every address of the payment session, as the order page judges Underpaid on them all.
    const key = row.idempotency_key

    if (key && !sessions.has(key)) {
      sessions.set(key, await store.listByKey(key))
    }

    const settings = settingsOf(issuers.get(row.xpub_id))
    const payment = await viewOf(store, row, outputs, settings)
    const received = [...payment.outputs, ...payment.late, ...payment.extra].reduce(
      (sum, output) => sum + output.satoshis,
      0
    )
    const session = sessionOf(row)
    const order = session ? orders.get(session) : undefined

    list.push({
      address: row.id,
      session_id: session,
      txid: row.txid ?? outputs.find((output) => output.address === row.id && output.kind !== "before_issue")?.txid ?? null,
      order_id: order?.order_id ?? null,
      order_display_id: order?.display_id ?? null,
      currency_code: row.currency_code,
      amount:
        row.status === "settled" && received === row.paid_satoshis
          ? row.paid_fiat
          : roundFiat((row.fiat_amount * received) / row.expected_satoshis, row.currency_code),
      amount_bsv: satoshisToBsvString(received),
      status: statusOf(row, payment),
      badges: badgesOf(row, payment, settings, (key && sessions.get(key)) || [row]),
      updated_at: row.last_checked_at ?? row.updated_at,
    })
  }

  return list
}
