import {
  ACTIVE_GRACE_MS,
  AddressPatch,
  AddressRow,
  BsvStore,
  OutputRow,
  SkippedRow,
  UpdateGuard,
  WindowRow,
} from "../store"

/** An in-memory store with the same rules as the SQL statements, for unit tests. */
export class MemoryStore implements BsvStore {
  counters = new Map<string, number>()
  addresses = new Map<string, AddressRow>()
  outputs = new Map<string, OutputRow>()
  skipped = new Map<string, SkippedRow>()
  windows = new Map<string, WindowRow>()

  async allocateIndex(xpubId: string) {
    const current = this.counters.get(xpubId) ?? 0

    this.counters.set(xpubId, current + 1)

    return current
  }

  async peekNextIndex(xpubId: string) {
    return this.counters.get(xpubId) ?? 0
  }

  async insertAddress(row: AddressRow) {
    if (this.addresses.has(row.id)) {
      return false
    }

    // The unique index on (idempotency_key, sequence_no).
    if (
      row.idempotency_key !== null &&
      [...this.addresses.values()].some(
        (other) =>
          other.idempotency_key === row.idempotency_key &&
          other.sequence_no === row.sequence_no
      )
    ) {
      throw new Error("duplicate key value violates unique constraint (idempotency_key, sequence_no)")
    }

    this.addresses.set(row.id, { ...row })

    return true
  }

  async getAddress(address: string) {
    const row = this.addresses.get(address)

    return row ? { ...row } : undefined
  }

  async findPrimaryByKey(key: string) {
    return await this.findByKeyAndSequence(key, 0)
  }

  async findByKeyAndSequence(key: string, sequenceNo: number) {
    return (await this.listByKey(key)).find((row) => row.sequence_no === sequenceNo)
  }

  async listByKey(key: string) {
    return [...this.addresses.values()]
      .filter((row) => row.idempotency_key === key)
      .sort((a, b) => a.sequence_no - b.sequence_no)
      .map((row) => ({ ...row }))
  }

  async listAddresses(addresses: string[]) {
    return addresses
      .map((address) => this.addresses.get(address))
      .filter((row): row is AddressRow => Boolean(row))
      .map((row) => ({ ...row }))
  }

  async updateAddress(address: string, patch: AddressPatch, guard: UpdateGuard = {}) {
    const row = this.addresses.get(address)

    if (!row) {
      return false
    }

    if (guard.quoteVersion !== undefined && row.quote_version !== guard.quoteVersion) {
      return false
    }

    if (guard.notSettled && row.settled_at !== null) {
      return false
    }

    Object.assign(row, patch)

    return true
  }

  async claimOutput(output: OutputRow) {
    const existing = this.outputs.get(output.id)

    if (existing) {
      return { inserted: false, owner: existing.address }
    }

    this.outputs.set(output.id, { ...output })

    return { inserted: true, owner: output.address }
  }

  async setOutputHeight(id: string, height: number, options: { overwrite?: boolean } = {}) {
    const output = this.outputs.get(id)

    if (
      output &&
      (options.overwrite ? output.kind === "counted" : output.block_height === null)
    ) {
      output.block_height = height
    }
  }

  async setOutputKind(id: string, kind: OutputRow["kind"]) {
    const output = this.outputs.get(id)

    if (output && output.kind === "counted") {
      output.kind = kind
    }
  }

  async listOutputs(addresses: string[]) {
    return [...this.outputs.values()]
      .filter((output) => addresses.includes(output.address))
      .sort((a, b) => a.first_seen_at - b.first_seen_at || (a.id < b.id ? -1 : 1))
      .map((output) => ({ ...output }))
  }

  async dueAddresses(now: number, limit: number, xpubId?: string) {
    return [...this.addresses.values()]
      .filter(
        (row) =>
          row.next_check_at <= now &&
          row.watch_until > now &&
          (!xpubId || row.xpub_id === xpubId)
      )
      .sort((a, b) => a.next_check_at - b.next_check_at)
      .slice(0, limit)
      .map((row) => ({ ...row }))
  }

  async watchedPayments(now: number, readBefore: number, limit: number, xpubId?: string) {
    return [...this.addresses.values()]
      .filter(
        (row) =>
          row.status === "settled" &&
          row.watch_done_at === null &&
          row.watch_until > now &&
          (row.settled_at === null || row.settled_at <= readBefore) &&
          (row.last_watch_at === null || row.last_watch_at <= readBefore) &&
          (!xpubId || row.xpub_id === xpubId)
      )
      .sort((a, b) => (a.last_watch_at ?? 0) - (b.last_watch_at ?? 0))
      .slice(0, limit)
      .map((row) => ({ ...row }))
  }

  async unappliedAddresses(limit: number, xpubId?: string) {
    return [...this.addresses.values()]
      .filter(
        (row) =>
          row.observed_seq > row.applied_seq && (!xpubId || row.xpub_id === xpubId)
      )
      .slice(0, limit)
      .map((row) => ({ ...row }))
  }

  async addressesById(addresses: string[]) {
    return await this.listAddresses(addresses)
  }

  async activeAddresses(xpubId: string, now: number, limit: number) {
    return [...this.addresses.values()]
      .filter(
        (row) =>
          row.xpub_id === xpubId &&
          row.settled_at === null &&
          row.watch_until > now &&
          (row.status === "in_progress" ||
            (row.status === "new" && row.price_locked_until > now - ACTIVE_GRACE_MS))
      )
      .sort(
        (a, b) =>
          Number(b.status === "in_progress") - Number(a.status === "in_progress") ||
          b.issued_at - a.issued_at
      )
      .slice(0, limit)
      .map((row) => ({ ...row }))
  }

  async nudge(addresses: string[]) {
    for (const address of addresses) {
      const row = this.addresses.get(address)

      if (row && row.settled_at === null) {
        row.next_check_at = 0
      }
    }
  }

  async recordSkipped(rows: SkippedRow[]) {
    for (const row of rows) {
      if (!this.skipped.has(row.id)) {
        this.skipped.set(row.id, { ...row })
      }
    }
  }

  async lastUsedBelow(xpubId: string, index: number) {
    const paid = new Set([...this.outputs.values()].map((output) => output.address))
    const used = [
      ...[...this.addresses.values()]
        .filter((row) => row.xpub_id === xpubId && paid.has(row.id))
        .map((row) => row.derivation_index),
      ...[...this.skipped.values()]
        .filter((row) => row.xpub_id === xpubId && !this.addresses.has(row.id))
        .map((row) => row.derivation_index),
    ].filter((i) => i < index)

    return used.length ? Math.max(...used) : null
  }

  async claimGapWarning(xpubId: string, from: number) {
    const id = `gap:${xpubId}:${from}`

    if (this.windows.has(id)) {
      return false
    }

    this.windows.set(id, { id, used: 0, until: null, value: null })

    return true
  }

  async claimAlert(key: string) {
    const id = `alert:${key}`

    if (this.windows.has(id)) {
      return false
    }

    this.windows.set(id, { id, used: 0, until: null, value: null })

    return true
  }

  async clearAlert(key: string) {
    this.windows.delete(`alert:${key}`)
  }

  async reserve(id: string, limit: number, expiresAt: number) {
    if (limit < 1) {
      return false
    }

    const window = this.windows.get(id)

    if (!window) {
      this.windows.set(id, { id, used: 1, until: expiresAt, value: null })

      return true
    }

    if (window.used >= limit) {
      return false
    }

    window.used += 1

    return true
  }

  async getWindow(id: string) {
    const window = this.windows.get(id)

    return window ? { ...window } : undefined
  }

  async setWindow(
    id: string,
    state: { used?: number; until?: number | null; value?: string | null }
  ) {
    this.windows.set(id, {
      id,
      used: state.used ?? 0,
      until: state.until ?? null,
      value: state.value ?? null,
    })
  }

  async acquireLease(holder: string, ttlMs: number, now: number) {
    const lease = this.windows.get("lease:check")

    if (lease && (lease.until ?? 0) >= now) {
      return false
    }

    this.windows.set("lease:check", {
      id: "lease:check",
      used: 0,
      until: now + ttlMs,
      value: holder,
    })

    return true
  }

  async releaseLease(holder: string) {
    const lease = this.windows.get("lease:check")

    if (lease && lease.value === holder) {
      lease.until = 0
    }
  }

  async acquireNamedLease(id: string, holder: string, ttlMs: number, now: number) {
    const lease = this.windows.get(id)

    if (lease && (lease.until ?? 0) >= now && lease.value !== holder) {
      return false
    }

    this.windows.set(id, { id, used: 0, until: now + ttlMs, value: holder })

    return true
  }

  async releaseNamedLease(id: string, holder: string) {
    const lease = this.windows.get(id)

    if (lease && lease.value === holder) {
      lease.until = 0
    }
  }

  async purgeWindows(before: number) {
    for (const [id, window] of this.windows) {
      if (
        window.until !== null &&
        window.until < before &&
        id !== "tip" &&
        !id.startsWith("lease:") &&
        !id.startsWith("strike:")
      ) {
        this.windows.delete(id)
      }
    }
  }
}
