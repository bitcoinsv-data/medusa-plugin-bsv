/**
 * Every statement the payment rules depend on, in one file, used alike by the
 * payment provider, the check job, the subscriber and the store route.
 *
 * Money safety rests on single statements whose atomicity PostgreSQL
 * documents: the address counter is one INSERT ... ON CONFLICT DO UPDATE ...
 * RETURNING, an address and an output are primary keys, and the job lease and
 * the request windows are conditional upserts. Values always travel as
 * bindings, never spliced into SQL.
 */

export const PG_CONNECTION = "__pg_connection__"

export type AddressStatus = "new" | "in_progress" | "settled" | "canceled"
export type OutputKind = "counted" | "late" | "before_issue" | "rejected"

/** All times are epoch milliseconds; all satoshi amounts are safe integers. */
export interface AddressRow {
  id: string
  xpub_id: string
  derivation_index: number
  idempotency_key: string | null
  sequence_no: number
  session_id: string | null
  issued_at: number
  issued_height: number | null

  fiat_amount: number
  currency_code: string
  bsv_price: number
  price_source: string | null
  price_time: number | null
  expected_satoshis: number
  price_locked_until: number
  quote_version: number

  status: AddressStatus
  settled_at: number | null
  canceled_at: number | null
  captured_at: number | null
  paid_satoshis: number
  paid_fiat: number
  confirmations: number
  txid: string | null

  next_check_at: number
  watch_until: number
  last_checked_at: number | null
  observed_seq: number
  applied_seq: number
  last_emitted_at: number | null
  observed_at: number | null
  requote_pending: boolean
}

export type AddressPatch = Partial<
  Omit<AddressRow, "id" | "xpub_id" | "derivation_index">
>

export interface OutputRow {
  id: string
  txid: string
  vout: number
  address: string
  satoshis: number
  block_height: number | null
  first_seen_at: number
  reported_by: string
  kind: OutputKind
}

export interface WindowRow {
  id: string
  used: number
  until: number | null
  value: string | null
}

/** The statuses the BSV payments list in Admin filters on. */
export type ReceivedStatus = "all" | "complete" | "pending" | "cancelled"

/** What the BSV payments list in Admin asks for. */
export interface ReceivedFilter {
  status?: ReceivedStatus
  /** Text to find in the address, a txid, or a payment session id. */
  q?: string
  /** Payment sessions whose addresses match too: those of an order found by its number. */
  sessionIds?: string[]
}

/** An address in the BSV payments list, with the time its row was last written. */
export type ReceivedRow = AddressRow & { updated_at: number }

/** An alert waiting in its window row to be sent. */
export interface StoredAlert {
  key: string
  value: string
}

export interface UpdateGuard {
  /** Only write if the quote was not changed meanwhile. */
  quoteVersion?: number
  /** Only write while the row has this status. */
  status?: AddressStatus
  /** Only write while the row is settled since this time. */
  settledAt?: number
  /** Only write if no other run recorded a change meanwhile. */
  observedSeq?: number
}

/** One of several addresses that change together. */
export interface AddressChange {
  address: string
  patch: AddressPatch
  guard?: UpdateGuard
}

/**
 * When a row Medusa has not finished with is announced again: at every run
 * while it was seen after `eagerSince`, then when its last announcement is
 * from before `againBefore`, and no more once it was seen before
 * `giveUpBefore`. A row that was never announced is always due.
 */
export interface AnnounceTimes {
  eagerSince: number
  againBefore: number
  giveUpBefore: number
}

export interface BsvStore {
  /** Next index of the account, never twice. */
  allocateIndex(xpubId: string): Promise<number>
  /** Next index without taking it. */
  peekNextIndex(xpubId: string): Promise<number>
  /**
   * False when the address already exists. Throws when the session already
   * has a row with the same sequence number: the first request's row stands.
   */
  insertAddress(row: AddressRow): Promise<boolean>
  getAddress(address: string): Promise<AddressRow | undefined>
  findPrimaryByKey(key: string): Promise<AddressRow | undefined>
  findByKeyAndSequence(key: string, sequenceNo: number): Promise<AddressRow | undefined>
  listByKey(key: string): Promise<AddressRow[]>
  listAddresses(addresses: string[]): Promise<AddressRow[]>
  updateAddress(
    address: string,
    patch: AddressPatch,
    guard?: UpdateGuard
  ): Promise<boolean>
  /**
   * Makes all of these changes, or none when one of the rows is not as its
   * guard expects. The counted outputs in `late` are set aside with them.
   */
  updateAddresses(changes: AddressChange[], late?: string[]): Promise<boolean>
  /**
   * Records an output once. `inserted` is false when the output was already
   * recorded, and `owner` is then the address that owns it.
   */
  claimOutput(output: OutputRow): Promise<{ inserted: boolean; owner: string }>
  /**
   * Sets the block height of an output that has none. With `overwrite` it
   * replaces a height already there, for a counted output only: the capture
   * gate uses it on rows that are not settled, to follow a reorg.
   */
  setOutputHeight(id: string, height: number | null, options?: { overwrite?: boolean }): Promise<void>
  /** Moves an output to another ledger kind, only while it has the kind `from` (`counted` by default). */
  setOutputKind(id: string, kind: OutputKind, from?: OutputKind): Promise<void>
  listOutputs(addresses: string[]): Promise<OutputRow[]>
  /**
   * Rows of these keys due for a read: inside their watch window, or with a
   * payment being confirmed, whatever the window says. After them the rows
   * whose window ended less than `LAST_READ_MS` ago and that were not read
   * since: the last read of a window comes after its end.
   */
  dueAddresses(now: number, limit: number, xpubIds: string[]): Promise<AddressRow[]>
  /** Rows of these keys to announce to Medusa now, the longest waiting first. */
  unappliedAddresses(limit: number, xpubIds: string[], times: AnnounceTimes): Promise<AddressRow[]>
  /** Every wallet key that has addresses. */
  xpubIds(): Promise<string[]>
  /** One address of a key and the payment session it was handed out for. */
  anyKeyOf(xpubId: string): Promise<{ address: string; idempotency_key: string | null } | undefined>
  /**
   * Addresses that received money, newest first, for the BSV payments list
   * in Admin, each with the time its row was last written.
   */
  listReceivedAddresses(
    filter: ReceivedFilter & { offset?: number; limit?: number }
  ): Promise<ReceivedRow[]>
  countReceivedAddresses(filter: ReceivedFilter): Promise<number>
  /** Rows by address, for a check of a few rows. Deleted rows are left out. */
  addressesById(addresses: string[]): Promise<AddressRow[]>
  /**
   * Rows a payment can still arrive on right now: in progress, or new with the
   * quote valid or ended less than a minute ago. Rows in progress come first,
   * then the newest. At most `limit`.
   */
  activeAddresses(xpubId: string, now: number, limit: number): Promise<AddressRow[]>
  /**
   * Puts the rows first in line for the next check (their next check is the
   * epoch). Rows that are settled are left alone. It writes nothing else.
   */
  nudge(addresses: string[]): Promise<void>

  /**
   * Claims a merchant alert: true for the one caller that records it, false
   * when it was already raised. One window row `alert:<key>`, no expiry,
   * holding `value` (what is left to send).
   */
  claimAlert(key: string, value?: string | null): Promise<boolean>
  /** Lets an alert be raised again, for a problem that cleared. */
  clearAlert(key: string): Promise<void>
  /** Whether an alert whose key starts with `prefix` is recorded. */
  hasAlert(prefix: string): Promise<boolean>
  /** Alerts still to be sent. */
  pendingAlerts(): Promise<StoredAlert[]>
  /** Records how sending an alert went. */
  markAlert(key: string, value: string): Promise<void>

  reserve(id: string, limit: number, expiresAt: number): Promise<boolean>
  getWindow(id: string): Promise<WindowRow | undefined>
  setWindow(
    id: string,
    state: { used?: number; until?: number | null; value?: string | null }
  ): Promise<void>
  acquireLease(holder: string, ttlMs: number, now: number): Promise<boolean>
  releaseLease(holder: string): Promise<void>
  /**
   * A named lease (a window row `lease:...`): taken when free or expired, and
   * renewed when `holder` already has it. False when someone else holds it.
   */
  acquireNamedLease(id: string, holder: string, ttlMs: number, now: number): Promise<boolean>
  releaseNamedLease(id: string, holder: string): Promise<void>
  purgeWindows(before: number): Promise<void>
}

export interface Connection {
  raw(
    sql: string,
    bindings?: readonly unknown[]
  ): Promise<{ rows?: Record<string, unknown>[] }>
  /** Runs the work in one database transaction, undone when it throws. */
  transaction<T>(work: (transaction: Pick<Connection, "raw">) => Promise<T>): Promise<T>
}

/** A new address is still followed by the live line this long after its quote ended. */
export const ACTIVE_GRACE_MS = 60_000

/** The last read of an address may come this long (7 days) after its window ended, when the server was off. */
export const LAST_READ_MS = 7 * 24 * 60 * 60 * 1000

const TIME_COLUMNS = new Set([
  "issued_at",
  "price_time",
  "price_locked_until",
  "settled_at",
  "canceled_at",
  "captured_at",
  "next_check_at",
  "watch_until",
  "last_checked_at",
  "last_emitted_at",
  "observed_at",
])

const ADDRESS_COLUMNS = [
  "id",
  "xpub_id",
  "derivation_index",
  "idempotency_key",
  "sequence_no",
  "session_id",
  "issued_at",
  "issued_height",
  "fiat_amount",
  "currency_code",
  "bsv_price",
  "price_source",
  "price_time",
  "expected_satoshis",
  "price_locked_until",
  "quote_version",
  "status",
  "settled_at",
  "canceled_at",
  "captured_at",
  "paid_satoshis",
  "paid_fiat",
  "confirmations",
  "txid",
  "next_check_at",
  "watch_until",
  "last_checked_at",
  "observed_seq",
  "applied_seq",
  "last_emitted_at",
  "observed_at",
  "requote_pending",
] as const

const PATCH_COLUMNS = new Set<string>(
  ADDRESS_COLUMNS.filter(
    (column) => !["id", "xpub_id", "derivation_index"].includes(column)
  )
)

const ms = (value: unknown): number | null =>
  value === null || value === undefined ? null : new Date(value as Date).getTime()

const num = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value)

function toAddressRow(row: Record<string, unknown>): AddressRow {
  return {
    id: String(row.id),
    xpub_id: String(row.xpub_id),
    derivation_index: Number(row.derivation_index),
    idempotency_key: (row.idempotency_key as string | null) ?? null,
    sequence_no: Number(row.sequence_no),
    session_id: (row.session_id as string | null) ?? null,
    issued_at: ms(row.issued_at) as number,
    issued_height: num(row.issued_height),
    fiat_amount: Number(row.fiat_amount),
    currency_code: String(row.currency_code),
    bsv_price: Number(row.bsv_price),
    price_source: (row.price_source as string | null) ?? null,
    price_time: ms(row.price_time),
    expected_satoshis: Number(row.expected_satoshis),
    price_locked_until: ms(row.price_locked_until) as number,
    quote_version: Number(row.quote_version),
    status: row.status as AddressStatus,
    settled_at: ms(row.settled_at),
    canceled_at: ms(row.canceled_at),
    captured_at: ms(row.captured_at),
    paid_satoshis: Number(row.paid_satoshis),
    paid_fiat: Number(row.paid_fiat),
    confirmations: Number(row.confirmations),
    txid: (row.txid as string | null) ?? null,
    next_check_at: ms(row.next_check_at) as number,
    watch_until: ms(row.watch_until) as number,
    last_checked_at: ms(row.last_checked_at),
    observed_seq: Number(row.observed_seq),
    applied_seq: Number(row.applied_seq),
    last_emitted_at: ms(row.last_emitted_at),
    observed_at: ms(row.observed_at),
    requote_pending: Boolean(row.requote_pending),
  }
}

function toOutputRow(row: Record<string, unknown>): OutputRow {
  return {
    id: String(row.id),
    txid: String(row.txid),
    vout: Number(row.vout),
    address: String(row.address),
    satoshis: Number(row.satoshis),
    block_height: num(row.block_height),
    first_seen_at: ms(row.first_seen_at) as number,
    reported_by: String(row.reported_by),
    kind: row.kind as OutputKind,
  }
}

function dbValue(column: string, value: unknown): unknown {
  if (TIME_COLUMNS.has(column)) {
    return value === null || value === undefined ? null : new Date(value as number)
  }

  if (
    column === "expected_satoshis" ||
    column === "paid_satoshis" ||
    column === "fiat_amount" ||
    column === "bsv_price" ||
    column === "paid_fiat"
  ) {
    return String(value)
  }

  return value ?? null
}

const placeholders = (count: number) => Array(count).fill("?").join(", ")

/** Text for a LIKE pattern, taken literally. */
export const likeText = (text: string) => text.replace(/[%_\\]/g, "\\$&")

/** The value of an alert waiting to be sent starts with this. */
export const PENDING_ALERT = '{"state":"pending"'

const RECEIVED_STATUSES: Record<Exclude<ReceivedStatus, "all">, string[]> = {
  complete: ["settled"],
  pending: ["new", "in_progress"],
  cancelled: ["canceled"],
}

/** The WHERE clause of the BSV payments list, and its bindings. */
function receivedWhere(filter: ReceivedFilter): { sql: string; bindings: unknown[] } {
  const parts = [
    "a.deleted_at IS NULL",
    "EXISTS (SELECT 1 FROM bsv_payment_output o WHERE o.address = a.id AND o.kind IN ('counted', 'late'))",
  ]
  const bindings: unknown[] = []
  const statuses = filter.status && filter.status !== "all" ? RECEIVED_STATUSES[filter.status] : undefined

  if (statuses) {
    parts.push(`a.status IN (${placeholders(statuses.length)})`)
    bindings.push(...statuses)
  }

  const q = filter.q?.trim().slice(0, 100)
  const sessions = filter.sessionIds ?? []

  if (q || sessions.length) {
    const any: string[] = []

    if (q) {
      const pattern = `%${likeText(q)}%`

      any.push(
        "a.id ILIKE ?",
        "a.txid ILIKE ?",
        "a.session_id ILIKE ?",
        "a.idempotency_key ILIKE ?",
        "EXISTS (SELECT 1 FROM bsv_payment_output t WHERE t.address = a.id AND t.txid ILIKE ?)"
      )
      bindings.push(pattern, pattern, pattern, pattern, pattern)
    }

    if (sessions.length) {
      any.push(
        `a.session_id IN (${placeholders(sessions.length)})`,
        `a.idempotency_key IN (${placeholders(sessions.length)})`
      )
      bindings.push(...sessions, ...sessions)
    }

    parts.push(`(${any.join(" OR ")})`)
  }

  return { sql: parts.join(" AND "), bindings }
}

export class PgStore implements BsvStore {
  constructor(private readonly db: Connection) {}

  private async rows(sql: string, bindings: unknown[] = [], db: Pick<Connection, "raw"> = this.db) {
    const result = await db.raw(sql, bindings)

    return result.rows ?? []
  }

  async allocateIndex(xpubId: string): Promise<number> {
    const rows = await this.rows(
      `INSERT INTO bsv_payment_counter (id, next_index) VALUES (?, 1)
       ON CONFLICT (id) DO UPDATE SET next_index = bsv_payment_counter.next_index + 1, updated_at = now()
       RETURNING next_index - 1 AS "index"`,
      [xpubId]
    )

    return Number(rows[0].index)
  }

  async peekNextIndex(xpubId: string): Promise<number> {
    const rows = await this.rows(
      "SELECT next_index FROM bsv_payment_counter WHERE id = ?",
      [xpubId]
    )

    return rows.length ? Number(rows[0].next_index) : 0
  }

  async insertAddress(row: AddressRow): Promise<boolean> {
    const values = ADDRESS_COLUMNS.map((column) =>
      dbValue(column, row[column as keyof AddressRow])
    )
    const rows = await this.rows(
      `INSERT INTO bsv_payment_address (${ADDRESS_COLUMNS.join(", ")})
       VALUES (${placeholders(ADDRESS_COLUMNS.length)})
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      values
    )

    return rows.length === 1
  }

  async getAddress(address: string): Promise<AddressRow | undefined> {
    const rows = await this.rows(
      "SELECT * FROM bsv_payment_address WHERE id = ? AND deleted_at IS NULL",
      [address]
    )

    return rows.length ? toAddressRow(rows[0]) : undefined
  }

  async findPrimaryByKey(key: string): Promise<AddressRow | undefined> {
    return await this.findByKeyAndSequence(key, 0)
  }

  async findByKeyAndSequence(
    key: string,
    sequenceNo: number
  ): Promise<AddressRow | undefined> {
    const rows = await this.rows(
      `SELECT * FROM bsv_payment_address
       WHERE idempotency_key = ? AND sequence_no = ? AND deleted_at IS NULL`,
      [key, sequenceNo]
    )

    return rows.length ? toAddressRow(rows[0]) : undefined
  }

  async listByKey(key: string): Promise<AddressRow[]> {
    const rows = await this.rows(
      `SELECT * FROM bsv_payment_address
       WHERE idempotency_key = ? AND deleted_at IS NULL ORDER BY sequence_no`,
      [key]
    )

    return rows.map(toAddressRow)
  }

  async listAddresses(addresses: string[]): Promise<AddressRow[]> {
    if (!addresses.length) {
      return []
    }

    const rows = await this.rows(
      `SELECT * FROM bsv_payment_address
       WHERE id IN (${placeholders(addresses.length)}) AND deleted_at IS NULL`,
      addresses
    )

    return rows.map(toAddressRow)
  }

  async updateAddresses(changes: AddressChange[], late: string[] = []): Promise<boolean> {
    const refused = new Error("An address is not as expected")

    try {
      return await this.db.transaction(async (transaction) => {
        for (const { address, patch, guard } of changes) {
          if (!(await this.updateAddress(address, patch, guard, transaction))) {
            throw refused
          }
        }

        for (const id of late) {
          await this.setOutputKind(id, "late", "counted", transaction)
        }

        return true
      })
    } catch (error) {
      if (error === refused) {
        return false
      }

      throw error
    }
  }

  async updateAddress(
    address: string,
    patch: AddressPatch,
    guard: UpdateGuard = {},
    db?: Pick<Connection, "raw">
  ): Promise<boolean> {
    const columns = Object.keys(patch).filter((column) => {
      if (!PATCH_COLUMNS.has(column)) {
        throw new Error(`Unknown column ${column}`)
      }
      return true
    })

    if (!columns.length) {
      return true
    }

    const sets = columns.map((column) => `${column} = ?`)
    const bindings: unknown[] = columns.map((column) =>
      dbValue(column, patch[column as keyof AddressPatch])
    )
    let where = "id = ?"

    bindings.push(address)

    if (guard.quoteVersion !== undefined) {
      where += " AND quote_version = ?"
      bindings.push(guard.quoteVersion)
    }

    if (guard.status !== undefined) {
      where += " AND status = ?"
      bindings.push(guard.status)
    }

    if (guard.settledAt !== undefined) {
      where += " AND settled_at = ?"
      bindings.push(new Date(guard.settledAt))
    }

    if (guard.observedSeq !== undefined) {
      where += " AND observed_seq = ?"
      bindings.push(guard.observedSeq)
    }

    const rows = await this.rows(
      `UPDATE bsv_payment_address SET ${sets.join(", ")}, updated_at = now()
       WHERE ${where} RETURNING id`,
      bindings,
      db
    )

    return rows.length === 1
  }

  async claimOutput(
    output: OutputRow
  ): Promise<{ inserted: boolean; owner: string }> {
    const inserted = await this.rows(
      `INSERT INTO bsv_payment_output
         (id, txid, vout, address, satoshis, block_height, first_seen_at, reported_by, kind)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING RETURNING id`,
      [
        output.id,
        output.txid,
        output.vout,
        output.address,
        String(output.satoshis),
        output.block_height,
        new Date(output.first_seen_at),
        output.reported_by,
        output.kind,
      ]
    )

    if (inserted.length === 1) {
      return { inserted: true, owner: output.address }
    }

    const owner = await this.rows(
      "SELECT address FROM bsv_payment_output WHERE id = ?",
      [output.id]
    )

    return { inserted: false, owner: String(owner[0].address) }
  }

  async setOutputHeight(
    id: string,
    height: number | null,
    options: { overwrite?: boolean } = {}
  ): Promise<void> {
    await this.rows(
      options.overwrite
        ? `UPDATE bsv_payment_output SET block_height = ?, updated_at = now()
           WHERE id = ? AND kind = 'counted' AND block_height IS DISTINCT FROM ?`
        : `UPDATE bsv_payment_output SET block_height = ?, updated_at = now()
           WHERE id = ? AND block_height IS NULL`,
      options.overwrite ? [height, id, height] : [height, id]
    )
  }

  async setOutputKind(
    id: string,
    kind: OutputKind,
    from: OutputKind = "counted",
    db?: Pick<Connection, "raw">
  ): Promise<void> {
    await this.rows(
      `UPDATE bsv_payment_output SET kind = ?, updated_at = now()
       WHERE id = ? AND kind = ?`,
      [kind, id, from],
      db
    )
  }

  async listOutputs(addresses: string[]): Promise<OutputRow[]> {
    if (!addresses.length) {
      return []
    }

    const rows = await this.rows(
      `SELECT * FROM bsv_payment_output
       WHERE address IN (${placeholders(addresses.length)}) ORDER BY first_seen_at, id`,
      addresses
    )

    return rows.map(toOutputRow)
  }

  async dueAddresses(now: number, limit: number, xpubIds: string[]): Promise<AddressRow[]> {
    if (!xpubIds.length) {
      return []
    }

    const rows = await this.rows(
      `SELECT * FROM bsv_payment_address
       WHERE next_check_at <= ?
         AND (watch_until > ? OR status = 'in_progress'
           OR (watch_until > ? AND (last_checked_at IS NULL OR last_checked_at < watch_until)))
         AND deleted_at IS NULL AND xpub_id IN (${placeholders(xpubIds.length)})
       ORDER BY (watch_until > ? OR status = 'in_progress') DESC, next_check_at LIMIT ?`,
      [
        new Date(now),
        new Date(now),
        new Date(now - LAST_READ_MS),
        ...xpubIds,
        new Date(now),
        limit,
      ]
    )

    return rows.map(toAddressRow)
  }

  async unappliedAddresses(
    limit: number,
    xpubIds: string[],
    times: AnnounceTimes
  ): Promise<AddressRow[]> {
    if (!xpubIds.length) {
      return []
    }

    const rows = await this.rows(
      `SELECT * FROM bsv_payment_address
       WHERE observed_seq > applied_seq AND deleted_at IS NULL
         AND xpub_id IN (${placeholders(xpubIds.length)})
         AND (last_emitted_at IS NULL OR observed_at IS NULL OR observed_at >= ?
           OR (observed_at >= ? AND last_emitted_at <= ?))
       ORDER BY last_emitted_at NULLS FIRST LIMIT ?`,
      [
        ...xpubIds,
        new Date(times.eagerSince),
        new Date(times.giveUpBefore),
        new Date(times.againBefore),
        limit,
      ]
    )

    return rows.map(toAddressRow)
  }

  async xpubIds(): Promise<string[]> {
    const rows = await this.rows("SELECT DISTINCT xpub_id FROM bsv_payment_address")

    return rows.map((row) => String(row.xpub_id))
  }

  async anyKeyOf(
    xpubId: string
  ): Promise<{ address: string; idempotency_key: string | null } | undefined> {
    const rows = await this.rows(
      `SELECT id, idempotency_key FROM bsv_payment_address
       WHERE xpub_id = ? AND idempotency_key IS NOT NULL ORDER BY issued_at DESC LIMIT 1`,
      [xpubId]
    )

    return rows.length
      ? { address: String(rows[0].id), idempotency_key: (rows[0].idempotency_key as string | null) ?? null }
      : undefined
  }

  async listReceivedAddresses(
    filter: ReceivedFilter & { offset?: number; limit?: number }
  ): Promise<ReceivedRow[]> {
    const where = receivedWhere(filter)
    const page = filter.limit === undefined ? "" : " LIMIT ? OFFSET ?"
    const rows = await this.rows(
      `SELECT a.* FROM bsv_payment_address a WHERE ${where.sql}
       ORDER BY a.created_at DESC, a.id${page}`,
      filter.limit === undefined
        ? where.bindings
        : [...where.bindings, filter.limit, filter.offset ?? 0]
    )

    return rows.map((row) => ({ ...toAddressRow(row), updated_at: ms(row.updated_at) as number }))
  }

  async countReceivedAddresses(filter: ReceivedFilter): Promise<number> {
    const where = receivedWhere(filter)
    const rows = await this.rows(
      `SELECT COUNT(*) AS count FROM bsv_payment_address a WHERE ${where.sql}`,
      where.bindings
    )

    return Number(rows[0]?.count ?? 0)
  }

  async addressesById(addresses: string[]): Promise<AddressRow[]> {
    return await this.listAddresses(addresses)
  }

  async activeAddresses(xpubId: string, now: number, limit: number): Promise<AddressRow[]> {
    const rows = await this.rows(
      `SELECT * FROM bsv_payment_address
       WHERE xpub_id = ? AND deleted_at IS NULL AND settled_at IS NULL AND watch_until > ?
         AND (status = 'in_progress' OR (status = 'new' AND price_locked_until > ?))
       ORDER BY (status = 'in_progress') DESC, issued_at DESC LIMIT ?`,
      [xpubId, new Date(now), new Date(now - ACTIVE_GRACE_MS), limit]
    )

    return rows.map(toAddressRow)
  }

  async nudge(addresses: string[]): Promise<void> {
    if (!addresses.length) {
      return
    }

    await this.rows(
      `UPDATE bsv_payment_address SET next_check_at = to_timestamp(0), updated_at = now()
       WHERE id IN (${placeholders(addresses.length)}) AND settled_at IS NULL AND deleted_at IS NULL`,
      addresses
    )
  }

  async claimAlert(key: string, value: string | null = null): Promise<boolean> {
    const rows = await this.rows(
      `INSERT INTO bsv_payment_window (id, used, until, value) VALUES (?, 0, NULL, ?)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [`alert:${key}`, value]
    )

    return rows.length === 1
  }

  async clearAlert(key: string): Promise<void> {
    await this.rows("DELETE FROM bsv_payment_window WHERE id = ?", [`alert:${key}`])
  }

  async hasAlert(prefix: string): Promise<boolean> {
    const rows = await this.rows(
      "SELECT id FROM bsv_payment_window WHERE id LIKE ? LIMIT 1",
      [`${likeText(`alert:${prefix}`)}%`]
    )

    return rows.length > 0
  }

  async pendingAlerts(): Promise<StoredAlert[]> {
    const rows = await this.rows(
      "SELECT id, value FROM bsv_payment_window WHERE id LIKE 'alert:%' AND value LIKE ? ORDER BY id",
      [`${likeText(PENDING_ALERT)}%`]
    )

    return rows.map((row) => ({ key: String(row.id).slice("alert:".length), value: String(row.value) }))
  }

  async markAlert(key: string, value: string): Promise<void> {
    await this.rows(
      "UPDATE bsv_payment_window SET value = ?, updated_at = now() WHERE id = ?",
      [value, `alert:${key}`]
    )
  }

  async reserve(id: string, limit: number, expiresAt: number): Promise<boolean> {
    if (limit < 1) {
      return false
    }

    const rows = await this.rows(
      `INSERT INTO bsv_payment_window (id, used, until) VALUES (?, 1, ?)
       ON CONFLICT (id) DO UPDATE SET used = bsv_payment_window.used + 1, updated_at = now()
       WHERE bsv_payment_window.used < ? RETURNING used`,
      [id, new Date(expiresAt), limit]
    )

    return rows.length === 1
  }

  async getWindow(id: string): Promise<WindowRow | undefined> {
    const rows = await this.rows(
      "SELECT id, used, until, value FROM bsv_payment_window WHERE id = ?",
      [id]
    )

    return rows.length
      ? {
          id: String(rows[0].id),
          used: Number(rows[0].used),
          until: ms(rows[0].until),
          value: (rows[0].value as string | null) ?? null,
        }
      : undefined
  }

  async setWindow(
    id: string,
    state: { used?: number; until?: number | null; value?: string | null }
  ): Promise<void> {
    await this.rows(
      `INSERT INTO bsv_payment_window (id, used, until, value) VALUES (?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET used = EXCLUDED.used, until = EXCLUDED.until,
         value = EXCLUDED.value, updated_at = now()`,
      [
        id,
        state.used ?? 0,
        state.until === null || state.until === undefined
          ? null
          : new Date(state.until),
        state.value ?? null,
      ]
    )
  }

  async acquireLease(holder: string, ttlMs: number, now: number): Promise<boolean> {
    const rows = await this.rows(
      `INSERT INTO bsv_payment_window (id, used, until, value) VALUES ('lease:check', 0, ?, ?)
       ON CONFLICT (id) DO UPDATE SET until = EXCLUDED.until, value = EXCLUDED.value, updated_at = now()
       WHERE bsv_payment_window.until < ? RETURNING id`,
      [new Date(now + ttlMs), holder, new Date(now)]
    )

    return rows.length === 1
  }

  async releaseLease(holder: string): Promise<void> {
    await this.rows(
      `UPDATE bsv_payment_window SET until = now() - interval '1 second', updated_at = now()
       WHERE id = 'lease:check' AND value = ?`,
      [holder]
    )
  }

  async acquireNamedLease(
    id: string,
    holder: string,
    ttlMs: number,
    now: number
  ): Promise<boolean> {
    const rows = await this.rows(
      `INSERT INTO bsv_payment_window (id, used, until, value) VALUES (?, 0, ?, ?)
       ON CONFLICT (id) DO UPDATE SET until = EXCLUDED.until, value = EXCLUDED.value, updated_at = now()
       WHERE bsv_payment_window.until < ? OR bsv_payment_window.value = ? RETURNING id`,
      [id, new Date(now + ttlMs), holder, new Date(now), holder]
    )

    return rows.length === 1
  }

  async releaseNamedLease(id: string, holder: string): Promise<void> {
    await this.rows(
      `UPDATE bsv_payment_window SET until = now() - interval '1 second', updated_at = now()
       WHERE id = ? AND value = ?`,
      [id, holder]
    )
  }

  async purgeWindows(before: number): Promise<void> {
    await this.rows(
      `DELETE FROM bsv_payment_window
       WHERE until < ? AND id NOT IN ('tip') AND id NOT LIKE 'lease:%'
         AND id NOT LIKE 'strike:%'`,
      [new Date(before)]
    )
  }
}

const stores = new WeakMap<object, BsvStore>()

/** The store on Medusa's own database connection, one per connection. */
export function storeFor(connection: Connection): BsvStore {
  let store = stores.get(connection)

  if (!store) {
    store = new PgStore(connection)
    stores.set(connection, store)
  }

  return store
}

/** A Knex instance is a function with `raw` and `transaction`. */
export function isConnection(value: unknown): value is Connection {
  return (
    (typeof value === "function" || (typeof value === "object" && value !== null)) &&
    typeof (value as { raw?: unknown }).raw === "function" &&
    typeof (value as { transaction?: unknown }).transaction === "function"
  )
}
