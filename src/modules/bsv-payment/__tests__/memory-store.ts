import {
  ACTIVE_GRACE_MS,
  LAST_READ_MS,
  AddressChange,
  AddressPatch,
  AddressRow,
  AnnounceTimes,
  BsvStore,
  OutputRow,
  PENDING_ALERT,
  ReceivedFilter,
  StoredAlert,
  UpdateGuard,
  WindowRow,
} from "../store"

const RECEIVED: Record<string, string[]> = {
  complete: ["settled"],
  pending: ["new", "in_progress"],
  cancelled: ["canceled"],
}

/** An in-memory store with the same rules as the SQL statements, for unit tests. */
export class MemoryStore implements BsvStore {
  counters = new Map<string, number>()
  addresses = new Map<string, AddressRow>()
  outputs = new Map<string, OutputRow>()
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

  async updateAddresses(changes: AddressChange[], late: string[] = []) {
    if (!changes.every(({ address, guard }) => this.allows(address, guard))) {
      return false
    }

    for (const { address, patch } of changes) {
      Object.assign(this.addresses.get(address)!, patch)
    }

    for (const id of late) {
      await this.setOutputKind(id, "late")
    }

    return true
  }

  async updateAddress(address: string, patch: AddressPatch, guard: UpdateGuard = {}) {
    if (!this.allows(address, guard)) {
      return false
    }

    Object.assign(this.addresses.get(address)!, patch)

    return true
  }

  private allows(address: string, guard: UpdateGuard = {}) {
    const row = this.addresses.get(address)

    if (!row) {
      return false
    }

    if (guard.quoteVersion !== undefined && row.quote_version !== guard.quoteVersion) {
      return false
    }

    if (guard.status !== undefined && row.status !== guard.status) {
      return false
    }

    if (guard.settledAt !== undefined && row.settled_at !== guard.settledAt) {
      return false
    }

    if (guard.observedSeq !== undefined && row.observed_seq !== guard.observedSeq) {
      return false
    }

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

  async setOutputKind(id: string, kind: OutputRow["kind"], from: OutputRow["kind"] = "counted") {
    const output = this.outputs.get(id)

    if (output && output.kind === from) {
      output.kind = kind
    }
  }

  async listOutputs(addresses: string[]) {
    return [...this.outputs.values()]
      .filter((output) => addresses.includes(output.address))
      .sort((a, b) => a.first_seen_at - b.first_seen_at || (a.id < b.id ? -1 : 1))
      .map((output) => ({ ...output }))
  }

  async dueAddresses(now: number, limit: number, xpubIds: string[]) {
    const watched = (row: AddressRow) => row.watch_until > now || row.status === "in_progress"

    return [...this.addresses.values()]
      .filter(
        (row) =>
          row.next_check_at <= now &&
          (watched(row) ||
            (row.watch_until > now - LAST_READ_MS &&
              (row.last_checked_at === null || row.last_checked_at < row.watch_until))) &&
          xpubIds.includes(row.xpub_id)
      )
      .sort((a, b) => Number(watched(b)) - Number(watched(a)) || a.next_check_at - b.next_check_at)
      .slice(0, limit)
      .map((row) => ({ ...row }))
  }

  async unappliedAddresses(limit: number, xpubIds: string[], times: AnnounceTimes) {
    return [...this.addresses.values()]
      .filter(
        (row) =>
          row.observed_seq > row.applied_seq &&
          xpubIds.includes(row.xpub_id) &&
          (row.last_emitted_at === null ||
            row.observed_at === null ||
            row.observed_at >= times.eagerSince ||
            (row.observed_at >= times.giveUpBefore && row.last_emitted_at <= times.againBefore))
      )
      .sort((a, b) => (a.last_emitted_at ?? -Infinity) - (b.last_emitted_at ?? -Infinity) || 0)
      .slice(0, limit)
      .map((row) => ({ ...row }))
  }

  async xpubIds() {
    return [...new Set([...this.addresses.values()].map((row) => row.xpub_id))]
  }

  async anyKeyOf(xpubId: string) {
    const found = [...this.addresses.values()]
      .filter((row) => row.xpub_id === xpubId && row.idempotency_key !== null)
      .sort((a, b) => b.issued_at - a.issued_at)[0]

    return found ? { address: found.id, idempotency_key: found.idempotency_key } : undefined
  }

  private received(filter: ReceivedFilter): AddressRow[] {
    const q = filter.q?.trim().slice(0, 100).toLowerCase()
    const sessions = filter.sessionIds ?? []
    const statuses = filter.status && filter.status !== "all" ? RECEIVED[filter.status] : undefined
    const has = (value: string | null) => Boolean(q && value && value.toLowerCase().includes(q))

    return [...this.addresses.values()]
      .filter((row) => {
        const outputs = [...this.outputs.values()].filter((output) => output.address === row.id)

        if (!outputs.some((output) => output.kind === "counted" || output.kind === "late")) {
          return false
        }

        if (statuses && !statuses.includes(row.status)) {
          return false
        }

        if (!q && !sessions.length) {
          return true
        }

        return (
          has(row.id) ||
          has(row.txid) ||
          has(row.session_id) ||
          has(row.idempotency_key) ||
          outputs.some((output) => has(output.txid)) ||
          sessions.includes(row.session_id ?? "") ||
          sessions.includes(row.idempotency_key ?? "")
        )
      })
      .sort((a, b) => b.issued_at - a.issued_at || (a.id < b.id ? -1 : 1))
  }

  async listReceivedAddresses(filter: ReceivedFilter & { offset?: number; limit?: number }) {
    const all = this.received(filter)
    const page =
      filter.limit === undefined
        ? all
        : all.slice(filter.offset ?? 0, (filter.offset ?? 0) + filter.limit)

    return page.map((row) => ({ ...row, updated_at: row.last_checked_at ?? row.issued_at }))
  }

  async countReceivedAddresses(filter: ReceivedFilter) {
    return this.received(filter).length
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

  async claimAlert(key: string, value: string | null = null) {
    const id = `alert:${key}`

    if (this.windows.has(id)) {
      return false
    }

    this.windows.set(id, { id, used: 0, until: null, value })

    return true
  }

  async clearAlert(key: string) {
    this.windows.delete(`alert:${key}`)
  }

  async hasAlert(prefix: string) {
    return [...this.windows.keys()].some((id) => id.startsWith(`alert:${prefix}`))
  }

  async pendingAlerts(): Promise<StoredAlert[]> {
    return [...this.windows.values()]
      .filter((window) => window.id.startsWith("alert:") && window.value?.startsWith(PENDING_ALERT))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map((window) => ({ key: window.id.slice("alert:".length), value: window.value! }))
  }

  async markAlert(key: string, value: string) {
    const window = this.windows.get(`alert:${key}`)

    if (window) {
      window.value = value
    }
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
