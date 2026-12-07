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

  /** When the payment was last read by transaction id after capture. */
  last_watch_at: number | null
  /** When the payment reached 6 confirmations and stopped being watched. */
  watch_done_at: number | null
  /** Consecutive reads in which no service had the transaction. */
  missing_reads: number
  /** When the transaction was found missing for good. Cleared if it is found again. */
  invalid_at: number | null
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

/** An address skipped at issuance because its transaction history shows it used. */
export interface SkippedRow {
  id: string
  xpub_id: string
  derivation_index: number
  reported_by: string
}

export interface WindowRow {
  id: string
  used: number
  until: number | null
  value: string | null
}

export interface UpdateGuard {
  /** Only write if the quote was not changed meanwhile. */
  quoteVersion?: number
  /** Only write while the row is not settled. */
  notSettled?: boolean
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
  /** Moves a counted output to another ledger kind, once. */
  setOutputKind(id: string, kind: OutputKind): Promise<void>
  listOutputs(addresses: string[]): Promise<OutputRow[]>
  dueAddresses(now: number, limit: number, xpubId?: string): Promise<AddressRow[]>
  /**
   * Settled rows still to be watched to 6 confirmations: not read since
   * `readBefore` and not settled since then (the capture gate has just read
   * those), inside the watch window. Least recently read first.
   */
  watchedPayments(
    now: number,
    readBefore: number,
    limit: number,
    xpubId?: string
  ): Promise<AddressRow[]>
  unappliedAddresses(limit: number, xpubId?: string): Promise<AddressRow[]>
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
  /** Records skipped addresses as used. An address already recorded is left alone. */
  recordSkipped(rows: SkippedRow[]): Promise<void>
  /**
   * The highest index below `index` known to be used: an address that received
   * an output of any kind, or one skipped because its history shows it used
   * and not handed out after all. Null when there is none.
   */
  lastUsedBelow(xpubId: string, index: number): Promise<number | null>
  /**
   * Claims the gap warning for the run of unused addresses that starts at
   * `from`: true for the one caller that records it, false when it was already
   * given for that run. One window row per run, `gap:<xpubId>:<from>`, with no
   * expiry.
   */
  claimGapWarning(xpubId: string, from: number): Promise<boolean>

  /**
   * Claims a merchant alert: true for the one caller that records it, false
   * when it was already raised. One window row `alert:<key>`, no expiry.
   */
  claimAlert(key: string): Promise<boolean>
  /** Lets an alert be raised again, for a problem that cleared. */
  clearAlert(key: string): Promise<void>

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
}

/** A new address is still watched this long after its quote ended (the same grace the ledger uses). */
export const ACTIVE_GRACE_MS = 60_000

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
  "last_watch_at",
  "watch_done_at",
  "invalid_at",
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
  "last_watch_at",
  "watch_done_at",
  "missing_reads",
  "invalid_at",
] as const

/**
 * The columns an insert writes: the ones added in 1.0.1 are left to their
 * database defaults, so a checkout still works before `db:migrate` is run.
 */
const INSERT_COLUMNS = ADDRESS_COLUMNS.filter(
  (column) =>
    !["last_watch_at", "watch_done_at", "missing_reads", "invalid_at"].includes(column)
)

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
    last_watch_at: ms(row.last_watch_at),
    watch_done_at: ms(row.watch_done_at),
    missing_reads: Number(row.missing_reads ?? 0),
    invalid_at: ms(row.invalid_at),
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

export class PgStore implements BsvStore {
  constructor(private readonly db: Connection) {}

  private async rows(sql: string, bindings: unknown[] = []) {
    const result = await this.db.raw(sql, bindings)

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
    const values = INSERT_COLUMNS.map((column) =>
      dbValue(column, row[column as keyof AddressRow])
    )
    const rows = await this.rows(
      `INSERT INTO bsv_payment_address (${INSERT_COLUMNS.join(", ")})
       VALUES (${placeholders(INSERT_COLUMNS.length)})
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

  async updateAddress(
    address: string,
    patch: AddressPatch,
    guard: UpdateGuard = {}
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

    if (guard.notSettled) {
      where += " AND settled_at IS NULL"
    }

    const rows = await this.rows(
      `UPDATE bsv_payment_address SET ${sets.join(", ")}, updated_at = now()
       WHERE ${where} RETURNING id`,
      bindings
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

  async setOutputKind(id: string, kind: OutputKind): Promise<void> {
    await this.rows(
      `UPDATE bsv_payment_output SET kind = ?, updated_at = now()
       WHERE id = ? AND kind = 'counted'`,
      [kind, id]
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

  async dueAddresses(now: number, limit: number, xpubId?: string): Promise<AddressRow[]> {
    const rows = await this.rows(
      `SELECT * FROM bsv_payment_address
       WHERE next_check_at <= ? AND watch_until > ? AND deleted_at IS NULL
         AND (?::text IS NULL OR xpub_id = ?)
       ORDER BY next_check_at LIMIT ?`,
      [new Date(now), new Date(now), xpubId ?? null, xpubId ?? null, limit]
    )

    return rows.map(toAddressRow)
  }

  async watchedPayments(
    now: number,
    readBefore: number,
    limit: number,
    xpubId?: string
  ): Promise<AddressRow[]> {
    const rows = await this.rows(
      `SELECT * FROM bsv_payment_address
       WHERE status = 'settled' AND watch_done_at IS NULL
         AND watch_until > ? AND (last_watch_at IS NULL OR last_watch_at <= ?)
         AND (settled_at IS NULL OR settled_at <= ?)
         AND deleted_at IS NULL AND (?::text IS NULL OR xpub_id = ?)
       ORDER BY last_watch_at NULLS FIRST LIMIT ?`,
      [new Date(now), new Date(readBefore), new Date(readBefore), xpubId ?? null, xpubId ?? null, limit]
    )

    return rows.map(toAddressRow)
  }

  async unappliedAddresses(limit: number, xpubId?: string): Promise<AddressRow[]> {
    const rows = await this.rows(
      `SELECT * FROM bsv_payment_address
       WHERE observed_seq > applied_seq AND deleted_at IS NULL
         AND (?::text IS NULL OR xpub_id = ?)
       ORDER BY last_emitted_at NULLS FIRST LIMIT ?`,
      [xpubId ?? null, xpubId ?? null, limit]
    )

    return rows.map(toAddressRow)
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

  async recordSkipped(rows: SkippedRow[]): Promise<void> {
    if (!rows.length) {
      return
    }

    await this.rows(
      `INSERT INTO bsv_payment_skipped (id, xpub_id, derivation_index, reported_by)
       VALUES ${rows.map(() => "(?, ?, ?, ?)").join(", ")}
       ON CONFLICT (id) DO NOTHING`,
      rows.flatMap((row) => [row.id, row.xpub_id, row.derivation_index, row.reported_by])
    )
  }

  async lastUsedBelow(xpubId: string, index: number): Promise<number | null> {
    const rows = await this.rows(
      `SELECT max(i) AS top FROM (
         SELECT a.derivation_index AS i
         FROM bsv_payment_output o
         JOIN bsv_payment_address a ON a.id = o.address
         WHERE a.xpub_id = ? AND a.derivation_index < ? AND a.deleted_at IS NULL
         UNION ALL
         SELECT s.derivation_index
         FROM bsv_payment_skipped s
         WHERE s.xpub_id = ? AND s.derivation_index < ? AND s.deleted_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM bsv_payment_address a WHERE a.id = s.id)
       ) used`,
      [xpubId, index, xpubId, index]
    )
    const top = rows[0]?.top

    return top === null || top === undefined ? null : Number(top)
  }

  async claimGapWarning(xpubId: string, from: number): Promise<boolean> {
    // One statement: only the caller that inserts the row gets it back.
    const rows = await this.rows(
      `INSERT INTO bsv_payment_window (id, used, until, value) VALUES (?, 0, NULL, NULL)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [`gap:${xpubId}:${from}`]
    )

    return rows.length === 1
  }

  async claimAlert(key: string): Promise<boolean> {
    const rows = await this.rows(
      `INSERT INTO bsv_payment_window (id, used, until, value) VALUES (?, 0, NULL, NULL)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [`alert:${key}`]
    )

    return rows.length === 1
  }

  async clearAlert(key: string): Promise<void> {
    await this.rows("DELETE FROM bsv_payment_window WHERE id = ?", [`alert:${key}`])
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
