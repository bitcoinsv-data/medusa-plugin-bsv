import { readdirSync, readFileSync } from "fs"
import path from "path"
import { Pool } from "pg"

import { AddressRow, BsvStore, OutputKind, PgStore } from "../store"
import { row } from "../../../providers/bsv/core/__tests__/helpers"
import { MemoryStore } from "./memory-store"

// Run on both stores, so the in-memory store of the unit tests answers as the SQL does.
async function gapFixture(store: BsvStore, xpub: string) {
  const other = `${xpub}:other`
  const hand = async (account: string, index: number) => {
    const id = `${account}-${index}`

    await store.insertAddress(row({ id, xpub_id: account, derivation_index: index, idempotency_key: `key-${id}` }))
  }
  const pay = async (account: string, index: number, kind: OutputKind = "counted") => {
    const address = `${account}-${index}`

    await store.claimOutput({
      id: `${address}:0`,
      txid: address,
      vout: 0,
      address,
      satoshis: 1,
      block_height: 1,
      first_seen_at: Date.now(),
      reported_by: "x",
      kind,
    })
  }
  const skip = (account: string, index: number) =>
    store.recordSkipped([
      { id: `${account}-skip-${index}`, xpub_id: account, derivation_index: index, reported_by: "whatsonchain" },
    ])

  // Handed out 0 to 6, 8, 10 to 14 and 16; 3 paid (rejected output), 12 paid,
  // 16 paid; 7 and 9 skipped as used; 15 has no row and no record.
  for (const index of [0, 1, 2, 3, 4, 5, 6, 8, 10, 11, 12, 13, 14, 16]) {
    await hand(xpub, index)
  }
  await pay(xpub, 3, "rejected")
  await pay(xpub, 12)
  await pay(xpub, 16)
  await skip(xpub, 7)
  await skip(xpub, 9)
  // Recording a skip twice changes nothing.
  await skip(xpub, 9)
  // A skip record for an address handed out after all (a second opinion did
  // not confirm it) does not count.
  await store.recordSkipped([
    { id: `${xpub}-13`, xpub_id: xpub, derivation_index: 13, reported_by: "whatsonchain" },
  ])
  // Another account's paid row, handed rows and skip change nothing.
  await hand(other, 20)
  await pay(other, 20)
  await hand(other, 1)
  await skip(other, 2)
}

const gapCases = (make: () => Promise<{ store: BsvStore; xpub: string }>) => {
  it("finds the highest index below a given one that received an output or was skipped as used", async () => {
    const { store, xpub } = await make()

    await gapFixture(store, xpub)

    expect(await store.lastUsedBelow(xpub, 0)).toBeNull()
    expect(await store.lastUsedBelow(xpub, 3)).toBeNull()
    // An output of any kind counts.
    expect(await store.lastUsedBelow(xpub, 4)).toBe(3)
    expect(await store.lastUsedBelow(xpub, 7)).toBe(3)
    expect(await store.lastUsedBelow(xpub, 8)).toBe(7)
    expect(await store.lastUsedBelow(xpub, 12)).toBe(9)
    expect(await store.lastUsedBelow(xpub, 13)).toBe(12)
    expect(await store.lastUsedBelow(xpub, 14)).toBe(12)
    // An index with no row and no record is not used; a used index above is not looked at.
    expect(await store.lastUsedBelow(xpub, 16)).toBe(12)
    expect(await store.lastUsedBelow(xpub, 17)).toBe(16)
    expect(await store.lastUsedBelow(xpub, 1000)).toBe(16)
    expect(await store.lastUsedBelow(`${xpub}:none`, 1000)).toBeNull()
  })

  it("gives the gap warning of a run to one caller only", async () => {
    const { store, xpub } = await make()

    expect(await store.claimGapWarning(xpub, 0)).toBe(true)
    expect(await store.claimGapWarning(xpub, 0)).toBe(false)
    expect(await store.claimGapWarning(`${xpub}:other`, 0)).toBe(true)
    // A new run; the first one stays claimed, also when its check comes last.
    expect(await store.claimGapWarning(xpub, 23)).toBe(true)
    expect(await store.claimGapWarning(xpub, 23)).toBe(false)
    expect(await store.claimGapWarning(xpub, 0)).toBe(false)

    // Many checkouts at the same moment: one wins.
    const claims = await Promise.all(Array.from({ length: 12 }, () => store.claimGapWarning(xpub, 40)))

    expect(claims.filter(Boolean)).toHaveLength(1)
    // The row has no expiry, so the job's purge keeps it.
    await store.purgeWindows(Date.now() + 86_400_000)
    expect(await store.claimGapWarning(xpub, 40)).toBe(false)
  })
}

function watchCases(make: () => Promise<{ store: BsvStore; xpub: string; id: (name: string) => string }>) {
  it("lists settled rows to watch, captured or not, least recently read first, and leaves out the rest", async () => {
    const { store, xpub, id } = await make()
    const now = Date.now()
    const watched = async (over: Partial<AddressRow>, name: string) => {
      const fresh = row({
        id: id(name),
        xpub_id: xpub,
        idempotency_key: `key-${id(name)}`,
        derivation_index: Math.floor(Math.random() * 1e9),
        status: "settled",
        settled_at: now - 600_000,
        watch_until: now + 86_400_000,
        ...over,
      })

      // An insert leaves the columns added in 1.0.1 to their defaults: set them after.
      await store.insertAddress(fresh)
      await store.updateAddress(fresh.id, {
        last_watch_at: fresh.last_watch_at,
        watch_done_at: fresh.watch_done_at,
        missing_reads: fresh.missing_reads,
        invalid_at: fresh.invalid_at,
      })
    }

    await watched({ last_watch_at: now - 600_000 }, "older")
    await watched({ last_watch_at: null }, "never")
    await watched({ last_watch_at: now - 30_000 }, "recent")
    await watched({ captured_at: null, last_watch_at: now - 300_000 }, "uncaptured")
    await watched({ watch_done_at: now - 10 }, "done")
    await watched({ watch_until: now - 1 }, "expired")
    await watched({ status: "in_progress", settled_at: null }, "open")
    // Settled a moment ago: the capture gate has just read it.
    await watched({ settled_at: now - 5000 }, "fresh")

    const due = await store.watchedPayments(now, now - 120_000, 10, xpub)

    expect(due.map((item) => item.id)).toEqual([id("never"), id("older"), id("uncaptured")])
    expect(await store.watchedPayments(now, now - 120_000, 1, xpub)).toHaveLength(1)
    expect(await store.watchedPayments(now, now - 120_000, 10, `${xpub}-other`)).toEqual([])

    await store.updateAddress(id("older"), {
      last_watch_at: now,
      missing_reads: 2,
      invalid_at: now,
      watch_done_at: null,
    })
    expect(await store.getAddress(id("older"))).toEqual(
      expect.objectContaining({ last_watch_at: now, missing_reads: 2, invalid_at: now, watch_done_at: null })
    )
  })

  it("gives an alert to one caller only until it is cleared", async () => {
    const { store, xpub } = await make()
    const key = `invalid:${xpub}:tx1`

    expect(await store.claimAlert(key)).toBe(true)
    expect(await store.claimAlert(key)).toBe(false)
    await store.purgeWindows(Date.now() + 86_400_000)
    expect(await store.claimAlert(key)).toBe(false)
    expect((await Promise.all(Array.from({ length: 8 }, () => store.claimAlert(`${key}:race`)))).filter(Boolean)).toHaveLength(1)
    await store.clearAlert(key)
    expect(await store.claimAlert(key)).toBe(true)
  })
}

describe("MemoryStore release 1.0.1 queries", () => {
  let n = 0

  watchCases(async () => {
    n += 1

    return { store: new MemoryStore(), xpub: `acct-w${n}`, id: (name) => `${name}-${n}` }
  })
})

describe("MemoryStore gap queries", () => {
  gapCases(async () => ({ store: new MemoryStore(), xpub: "acct" }))
})

// Runs against a real PostgreSQL when BSV_TEST_DATABASE_URL is set, skipped
// otherwise. The tables are made from the plugin's own migration.
const url = process.env.BSV_TEST_DATABASE_URL
const describeDb = url ? describe : describe.skip

describeDb("PgStore on PostgreSQL", () => {
  let pool: Pool
  let store: PgStore
  const schema = `bsv_store_test_${process.pid}`

  beforeAll(async () => {
    pool = new Pool({ connectionString: url, max: 12 })
    await pool.query(`create schema ${schema}`)
    pool.on("connect", (client) => {
      client.query(`set search_path to ${schema}`)
    })

    // Every migration of the module, in order.
    const dir = path.join(__dirname, "..", "migrations")
    const files = readdirSync(dir).filter((name) => /^Migration.*\.ts$/.test(name)).sort()
    const statements = files.flatMap((file) => {
      const source = readFileSync(path.join(dir, file), "utf8")
      const up = source.slice(source.indexOf("async up()"), source.indexOf("async down()"))

      return [...up.matchAll(/this\.addSql\(`([\s\S]*?)`\);/g)].map((m) => m[1])
    })

    const client = await pool.connect()

    await client.query(`set search_path to ${schema}`)
    for (const statement of statements) {
      await client.query(statement)
    }
    client.release()

    store = new PgStore({
      raw: async (sql, bindings = []) => {
        let index = 0
        const text = sql.replace(/\?/g, () => `$${++index}`)
        const result = await pool.query(text, bindings as unknown[])

        return { rows: result.rows }
      },
    })
  })

  afterAll(async () => {
    await pool?.query(`drop schema if exists ${schema} cascade`)
    await pool?.end()
  })

  const address = (id: string, overrides: Partial<AddressRow> = {}): AddressRow =>
    row({
      id,
      xpub_id: "acct",
      idempotency_key: `key-${id}`,
      derivation_index: Math.floor(Math.random() * 1e9),
      ...overrides,
    })

  it("hands out each index once, even when many ask at the same time", async () => {
    const results = await Promise.all(
      Array.from({ length: 50 }, () => store.allocateIndex("acct-concurrent"))
    )

    expect(new Set(results).size).toBe(50)
    expect(Math.min(...results)).toBe(0)
    expect(Math.max(...results)).toBe(49)
    expect(await store.peekNextIndex("acct-concurrent")).toBe(50)
  })

  it("starts a new account at zero", async () => {
    expect(await store.allocateIndex("acct-fresh")).toBe(0)
    expect(await store.allocateIndex("acct-fresh")).toBe(1)
  })

  it("stores an address once and reads it back with exact amounts", async () => {
    const first = address("addr-1", {
      fiat_amount: 1234.56,
      bsv_price: 25.3,
      expected_satoshis: 4_879_447_431,
    })

    expect(await store.insertAddress(first)).toBe(true)
    expect(await store.insertAddress({ ...first, derivation_index: 77 })).toBe(false)

    const stored = await store.getAddress("addr-1")

    expect(stored).toEqual(first)
  })

  it("finds a session's rows by its key and updates them under a quote guard", async () => {
    await store.insertAddress(address("addr-k0", { idempotency_key: "sess-k", sequence_no: 0 }))
    await store.insertAddress(address("addr-k1", { idempotency_key: "sess-k", sequence_no: 1 }))

    expect((await store.listByKey("sess-k")).map((item) => item.id)).toEqual([
      "addr-k0",
      "addr-k1",
    ])
    expect((await store.findPrimaryByKey("sess-k"))!.id).toBe("addr-k0")
    expect(await store.updateAddress("addr-k0", { fiat_amount: 5 }, { quoteVersion: 9 })).toBe(false)
    expect(await store.updateAddress("addr-k0", { fiat_amount: 5 }, { quoteVersion: 0 })).toBe(true)
    expect((await store.getAddress("addr-k0"))!.fiat_amount).toBe(5)
  })

  it("does not write a settled row when asked to guard against it", async () => {
    await store.insertAddress(address("addr-s", { status: "settled", settled_at: Date.now() }))

    expect(await store.updateAddress("addr-s", { fiat_amount: 1 }, { notSettled: true })).toBe(false)
  })

  it("allows one row for a session and sequence number, and finds it", async () => {
    await store.insertAddress(address("seq-0", { idempotency_key: "sess-seq", sequence_no: 0 }))

    const first = await store.insertAddress(
      address("seq-1a", { idempotency_key: "sess-seq", sequence_no: 1 })
    )

    await expect(
      store.insertAddress(address("seq-1b", { idempotency_key: "sess-seq", sequence_no: 1 }))
    ).rejects.toThrow()

    expect(first).toBe(true)
    expect((await store.findByKeyAndSequence("sess-seq", 1))!.id).toBe("seq-1a")
    expect(await store.findByKeyAndSequence("sess-seq", 2)).toBeUndefined()
  })

  it("moves a counted output to another kind once", async () => {
    await store.claimOutput({
      id: "k:0",
      txid: "k",
      vout: 0,
      address: "addr-k",
      satoshis: 5,
      block_height: null,
      first_seen_at: Date.now(),
      reported_by: "x",
      kind: "counted",
    })
    await store.setOutputKind("k:0", "late")
    await store.setOutputKind("k:0", "rejected")

    expect((await store.listOutputs(["addr-k"]))[0].kind).toBe("late")
  })

  it("records an output once: the first address that claims it keeps it", async () => {
    const output = {
      id: "tx:0",
      txid: "tx",
      vout: 0,
      address: "addr-1",
      satoshis: 123,
      block_height: null,
      first_seen_at: Date.now(),
      reported_by: "whatsonchain",
      kind: "counted" as const,
    }
    const results = await Promise.all([
      store.claimOutput(output),
      store.claimOutput({ ...output, address: "addr-other" }),
      store.claimOutput({ ...output, address: "addr-third" }),
    ])

    expect(results.filter((result) => result.inserted)).toHaveLength(1)
    expect(new Set(results.map((result) => result.owner)).size).toBe(1)

    await store.setOutputHeight("tx:0", 50)
    await store.setOutputHeight("tx:0", 99)

    const [stored] = await store.listOutputs([results[0].owner])

    expect(stored.block_height).toBe(50)

    // The capture gate may follow a reorg on a counted output, and only then.
    await store.setOutputHeight("tx:0", 51, { overwrite: true })
    expect((await store.listOutputs([results[0].owner]))[0].block_height).toBe(51)

    await store.setOutputKind("tx:0", "late")
    await store.setOutputHeight("tx:0", 77, { overwrite: true })
    expect((await store.listOutputs([results[0].owner]))[0].block_height).toBe(51)
  })

  it("lets one holder have the job lease at a time, and frees it on release or expiry", async () => {
    const now = Date.now()
    const grants = await Promise.all(
      Array.from({ length: 8 }, (_, i) => store.acquireLease(`holder-${i}`, 60_000, now))
    )

    expect(grants.filter(Boolean)).toHaveLength(1)

    const holder = `holder-${grants.indexOf(true)}`

    await store.releaseLease(holder)
    expect(await store.acquireLease("later", 60_000, Date.now())).toBe(true)
    expect(await store.acquireLease("too-soon", 60_000, Date.now())).toBe(false)
    expect(await store.acquireLease("after-expiry", 60_000, Date.now() + 61_000)).toBe(true)
  })

  it("keeps a named lease with one holder, renews it for the holder and frees it on release or expiry", async () => {
    const now = Date.now()
    const grants = await Promise.all(
      Array.from({ length: 8 }, (_, i) => store.acquireNamedLease("lease:listen:t", `holder-${i}`, 60_000, now))
    )

    expect(grants.filter(Boolean)).toHaveLength(1)

    const holder = `holder-${grants.indexOf(true)}`

    expect(await store.acquireNamedLease("lease:listen:t", "other", 60_000, now + 1000)).toBe(false)
    // The holder renews: the lease now runs from the renewal.
    expect(await store.acquireNamedLease("lease:listen:t", holder, 60_000, now + 50_000)).toBe(true)
    expect(await store.acquireNamedLease("lease:listen:t", "other", 60_000, now + 100_000)).toBe(false)
    await store.releaseNamedLease("lease:listen:t", "other")
    expect(await store.acquireNamedLease("lease:listen:t", "other", 60_000, Date.now())).toBe(false)
    await store.releaseNamedLease("lease:listen:t", holder)
    expect(await store.acquireNamedLease("lease:listen:t", "other", 60_000, Date.now())).toBe(true)
    expect(await store.acquireNamedLease("lease:listen:t", "third", 60_000, Date.now() + 61_000)).toBe(true)
    // Another name is another lease, and the job lease is untouched.
    expect(await store.acquireNamedLease("lease:listen:u", "x", 60_000, Date.now())).toBe(true)
  })

  it("lists the active rows, nudges them first in line, and leaves settled rows alone", async () => {
    const now = Date.now()
    const make = (id: string, overrides: Partial<AddressRow>) =>
      address(id, { xpub_id: "acct-active", next_check_at: now + 600_000, ...overrides })

    for (const item of [
      make("act-new", { status: "new", price_locked_until: now + 300_000 }),
      make("act-grace", { status: "new", price_locked_until: now - 30_000 }),
      make("act-old", { status: "new", price_locked_until: now - 120_000 }),
      make("act-progress", { status: "in_progress", price_locked_until: now - 120_000 }),
      make("act-settled", { status: "settled", settled_at: now }),
      make("act-canceled", { status: "canceled", canceled_at: now }),
      make("act-unwatched", { status: "in_progress", watch_until: now - 1000 }),
    ]) {
      await store.insertAddress(item)
    }

    const active = await store.activeAddresses("acct-active", now, 100)

    expect(active.map((item) => item.id).sort()).toEqual(["act-grace", "act-new", "act-progress"])
    expect(active[0].id).toBe("act-progress")
    expect(await store.activeAddresses("acct-active", now, 1)).toHaveLength(1)
    expect(await store.activeAddresses("another-account", now, 100)).toHaveLength(0)

    await store.nudge(["act-new", "act-settled"])
    expect((await store.getAddress("act-new"))!.next_check_at).toBe(0)
    expect((await store.getAddress("act-settled"))!.next_check_at).toBe(now + 600_000)
    expect((await store.getAddress("act-progress"))!.next_check_at).toBe(now + 600_000)
    expect((await store.addressesById(["act-new", "act-progress", "nope"])).map((item) => item.id).sort()).toEqual([
      "act-new",
      "act-progress",
    ])
    await store.nudge([])
  })

  it("stops granting calls at the limit of a window", async () => {
    const results = await Promise.all(
      Array.from({ length: 10 }, () => store.reserve("woc:s:1", 3, Date.now() + 60_000))
    )

    expect(results.filter(Boolean)).toHaveLength(3)
    expect(await store.reserve("woc:s:2", 3, Date.now() + 60_000)).toBe(true)
    expect(await store.reserve("woc:s:3", 0, Date.now() + 60_000)).toBe(false)
  })

  it("keeps window state, cooldowns and the tip, and purges only old windows", async () => {
    await store.setWindow("cooldown:bananablocks", { until: Date.now() + 60_000 })
    await store.setWindow("tip", { value: "905064:1", until: 1 })
    await store.reserve("woc:s:old", 1, 1000)
    await store.purgeWindows(Date.now())

    expect(await store.getWindow("woc:s:old")).toBeUndefined()
    expect((await store.getWindow("tip"))!.value).toBe("905064:1")
    expect((await store.getWindow("cooldown:bananablocks"))!.until).toBeGreaterThan(Date.now())
  })

  it("lists due and unapplied rows of one account", async () => {
    const now = Date.now()

    await store.insertAddress(
      address("due-1", { xpub_id: "acct-due", next_check_at: now - 10, watch_until: now + 1e6 })
    )
    await store.insertAddress(
      address("due-2", { xpub_id: "acct-due", next_check_at: now + 1e6, watch_until: now + 1e6 })
    )
    await store.insertAddress(
      address("due-3", { xpub_id: "acct-due", next_check_at: now - 10, watch_until: now - 1 })
    )
    await store.insertAddress(address("due-4", { xpub_id: "acct-due", observed_seq: 2, applied_seq: 1 }))

    const due = (await store.dueAddresses(now, 10, "acct-due")).map((item) => item.id)

    expect(due).toContain("due-1")
    expect(due).not.toContain("due-2")
    expect(due).not.toContain("due-3")
    expect((await store.unappliedAddresses(10, "acct-due")).map((item) => item.id)).toEqual([
      "due-4",
    ])
  })

  describe("release 1.0.1 queries", () => {
    let n = 0

    watchCases(async () => {
      n += 1

      return { store, xpub: `acct-w${n}-${process.pid}`, id: (name) => `${name}-pg${n}` }
    })
  })

  describe("gap queries", () => {
    let n = 0

    gapCases(async () => ({ store, xpub: `acct-gap-${(n += 1)}` }))
  })
})
