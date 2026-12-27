import { readdirSync, readFileSync } from "fs"
import path from "path"
import { Pool } from "pg"

import { AddressRow, AnnounceTimes, BsvStore, PgStore } from "../store"
import { row } from "../../../providers/bsv/core/__tests__/helpers"
import { MemoryStore } from "./memory-store"

function watchCases(make: () => Promise<{ store: BsvStore; xpub: string; id: (name: string) => string }>) {
  it("reads a payment being confirmed after its read window ended, and not a canceled row", async () => {
    const { store, xpub, id } = await make()
    const now = Date.now()
    const add = (name: string, over: Partial<AddressRow>) =>
      store.insertAddress(
        row({
          id: id(name),
          xpub_id: xpub,
          idempotency_key: `key-${id(name)}`,
          derivation_index: Math.floor(Math.random() * 1e9),
          next_check_at: now - 1000,
          watch_until: now - 1,
          ...over,
        })
      )

    await add("confirming", { status: "in_progress" })
    await add("canceled", { status: "canceled", canceled_at: now - 86_400_000, last_checked_at: now - 1 })
    await add("open", { status: "new", watch_until: now + 86_400_000 })

    const due = await store.dueAddresses(now, 10, [xpub])

    expect(due.map((item) => item.id).sort()).toEqual([id("confirming"), id("open")].sort())
    expect(await store.dueAddresses(now, 10, [`${xpub}-other`])).toEqual([])
  })

  it("gives an alert to one caller only until it is cleared", async () => {
    const { store, xpub } = await make()
    const key = `failed_to_confirm:${xpub}:tx1`

    expect(await store.claimAlert(key)).toBe(true)
    expect(await store.claimAlert(key)).toBe(false)
    await store.purgeWindows(Date.now() + 86_400_000)
    expect(await store.claimAlert(key)).toBe(false)
    expect((await Promise.all(Array.from({ length: 8 }, () => store.claimAlert(`${key}:race`)))).filter(Boolean)).toHaveLength(1)
    await store.clearAlert(key)
    expect(await store.claimAlert(key)).toBe(true)
  })
}

/** The rules the check job and the provider rely on, the same on both stores. */
function sharedCases(make: () => Promise<{ store: BsvStore; xpub: string; id: (name: string) => string }>) {
  const HOUR = 3_600_000
  const DAY = 24 * HOUR
  const setUp = async () => {
    const { store, xpub, id } = await make()

    return {
      store,
      xpub,
      id,
      add: (name: string, over: Partial<AddressRow> = {}) =>
        store.insertAddress(
          row({
            id: id(name),
            xpub_id: xpub,
            idempotency_key: `key-${id(name)}`,
            derivation_index: Math.floor(Math.random() * 1e9),
            ...over,
          })
        ),
      claim: (name: string, txid: string, kind: "counted" | "late" | "before_issue" = "counted") =>
        store.claimOutput({
          id: `${id(txid)}:0`,
          txid: id(txid),
          vout: 0,
          address: id(name),
          satoshis: 5,
          block_height: null,
          first_seen_at: Date.now(),
          reported_by: "x",
          kind,
        }),
    }
  }

  it("changes several addresses together, or none of them when one is not as expected", async () => {
    const { store, id, add } = await setUp()

    await add("one", { quote_version: 3 })
    await add("two", { quote_version: 5 })

    const change = (version: number) =>
      store.updateAddresses([
        { address: id("one"), patch: { fiat_amount: 60 }, guard: { quoteVersion: 3 } },
        { address: id("two"), patch: { fiat_amount: 40 }, guard: { quoteVersion: version } },
      ])
    const amounts = async () =>
      (await Promise.all(["one", "two"].map((name) => store.getAddress(id(name))))).map(
        (item) => item!.fiat_amount
      )
    const before = await amounts()

    expect(await change(4)).toBe(false)
    expect(await amounts()).toEqual(before)
    expect(await change(5)).toBe(true)
    expect(await amounts()).toEqual([60, 40])
  })

  it("sets outputs aside together with a settlement, or not at all when the row is not as expected", async () => {
    const { store, id, add, claim } = await setUp()

    await add("one", { observed_seq: 7 })
    await claim("one", "a")
    await claim("one", "b")

    const settle = (observedSeq: number) =>
      store.updateAddresses(
        [{ address: id("one"), patch: { paid_satoshis: 5 }, guard: { status: "new", observedSeq } }],
        [`${id("b")}:0`]
      )
    const kinds = async () =>
      Object.fromEntries((await store.listOutputs([id("one")])).map(({ txid, kind }) => [txid, kind]))

    expect(await settle(6)).toBe(false)
    expect(await kinds()).toEqual({ [id("a")]: "counted", [id("b")]: "counted" })
    expect((await store.getAddress(id("one")))!.paid_satoshis).toBe(0)

    expect(await settle(7)).toBe(true)
    expect(await kinds()).toEqual({ [id("a")]: "counted", [id("b")]: "late" })
    expect((await store.getAddress(id("one")))!.paid_satoshis).toBe(5)
  })

  it("reads an address once more after its window, behind the open ones, and for 7 days at most", async () => {
    const { store, xpub, id, add } = await setUp()
    const now = Math.floor(Date.now() / 1000) * 1000
    const ended = (watch_until: number, last_checked_at: number | null) => ({
      next_check_at: now - 9 * DAY,
      watch_until,
      last_checked_at,
    })

    await add("read-before-the-end", ended(now - HOUR, now - HOUR - 1))
    await add("read-at-the-end", ended(now - HOUR, now - HOUR))
    await add("never-read", ended(now - 2 * HOUR, null))
    await add("too-old", ended(now - 7 * DAY, null))
    await add("open", { next_check_at: now - 1000, watch_until: now + DAY })

    const due = async (limit: number) =>
      (await store.dueAddresses(now, limit, [xpub])).map((item) => item.id)

    expect((await due(10)).slice(1).sort()).toEqual([id("read-before-the-end"), id("never-read")].sort())
    expect(await due(1)).toEqual([id("open")])
  })

  it("announces what is due only, the longest waiting first, so rows that wait or were given up leave the room", async () => {
    const { store, xpub, id, add } = await setUp()
    const now = Date.now()
    const seen = (observed: number | null, emitted: number | null) => ({
      observed_seq: 1,
      observed_at: observed,
      last_emitted_at: emitted,
    })

    await add("fresh", seen(now - HOUR, now - 1000))
    await add("never", seen(now - 5 * DAY, null))
    await add("hourly-due", seen(now - 5 * HOUR, now - 2 * HOUR))
    await add("hourly-waits", seen(now - 5 * HOUR, now - HOUR / 2))
    await add("given-up", seen(now - 4 * DAY, now - 2 * DAY))
    await add("applied", { ...seen(now - HOUR, null), applied_seq: 1 })

    const times: AnnounceTimes = {
      eagerSince: now - 2 * HOUR,
      againBefore: now - HOUR,
      giveUpBefore: now - 3 * DAY,
    }
    const list = async (limit: number) =>
      (await store.unappliedAddresses(limit, [xpub], times)).map((item) => item.id)

    expect(await list(10)).toEqual([id("never"), id("hourly-due"), id("fresh")])
    expect(await list(2)).toEqual([id("never"), id("hourly-due")])
    expect(await store.unappliedAddresses(10, [`${xpub}-other`], times)).toEqual([])
  })

  it("writes only while the row has the status, or the settlement time, it was read with", async () => {
    const { store, id, add } = await setUp()
    const at = 1_796_299_200_123

    await add("seen", { status: "in_progress" })
    await add("settled", { status: "settled", settled_at: at })

    expect(await store.updateAddress(id("seen"), { fiat_amount: 1 }, { status: "new" })).toBe(false)
    expect(await store.updateAddress(id("seen"), { fiat_amount: 1 }, { status: "in_progress" })).toBe(true)

    const open = { status: "in_progress" as const, settled_at: null }

    expect(await store.updateAddress(id("settled"), open, { settledAt: at + 1 })).toBe(false)
    expect(await store.updateAddress(id("settled"), open, { settledAt: at })).toBe(true)
    expect(await store.updateAddress(id("settled"), open, { settledAt: at })).toBe(false)
    expect((await store.getAddress(id("settled")))!).toMatchObject(open)
  })

  it("moves an output from the kind it is said to have, and lists only addresses that hold money", async () => {
    const { store, xpub, id, add, claim } = await setUp()
    const kind = async () => (await store.listOutputs([id("a")]))[0].kind
    const listed = async () =>
      (await store.listReceivedAddresses({ q: id("a") })).filter((item) => item.xpub_id === xpub).length

    await add("a")
    await claim("a", "tx")
    expect(await listed()).toBe(1)

    await store.setOutputKind(`${id("tx")}:0`, "rejected")
    expect(await kind()).toBe("rejected")
    expect(await listed()).toBe(0)
    expect(await store.countReceivedAddresses({ q: id("a") })).toBe(0)

    await store.setOutputKind(`${id("tx")}:0`, "late")
    expect(await kind()).toBe("rejected")
    await store.setOutputKind(`${id("tx")}:0`, "counted", "rejected")
    expect(await kind()).toBe("counted")
    expect(await listed()).toBe(1)
  })
}

describe("MemoryStore rules", () => {
  let n = 0

  sharedCases(async () => {
    n += 1

    return { store: new MemoryStore(), xpub: `acct-r${n}`, id: (name) => `${name}-${n}` }
  })
})

describe("MemoryStore release 1.0.1 queries", () => {
  let n = 0

  watchCases(async () => {
    n += 1

    return { store: new MemoryStore(), xpub: `acct-w${n}`, id: (name) => `${name}-${n}` }
  })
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
      transaction: async (work) => {
        const client = await pool.connect()

        try {
          await client.query("begin")
          const result = await work({
            raw: async (sql, bindings = []) => {
              let index = 0
              const text = sql.replace(/\?/g, () => `$${++index}`)

              return { rows: (await client.query(text, bindings as unknown[])).rows }
            },
          })

          await client.query("commit")

          return result
        } catch (error) {
          await client.query("rollback")
          throw error
        } finally {
          client.release()
        }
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

    expect(await store.updateAddress("addr-s", { fiat_amount: 1 }, { status: "new" })).toBe(false)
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
      address("due-3", { xpub_id: "acct-due", next_check_at: now - 10, watch_until: now - 1, last_checked_at: now })
    )
    await store.insertAddress(address("due-4", { xpub_id: "acct-due", observed_seq: 2, applied_seq: 1 }))

    const due = (await store.dueAddresses(now, 10, ["acct-due"])).map((item) => item.id)

    expect(due).toContain("due-1")
    expect(due).not.toContain("due-2")
    expect(due).not.toContain("due-3")
    expect(
      (
        await store.unappliedAddresses(10, ["acct-due"], {
          eagerSince: now,
          againBefore: now,
          giveUpBefore: now,
        })
      ).map((item) => item.id)
    ).toEqual(["due-4"])
  })

  describe("rules", () => {
    let n = 0

    sharedCases(async () => {
      n += 1

      return { store, xpub: `acct-r${n}-${process.pid}`, id: (name) => `${name}-pgr${n}` }
    })
  })

  describe("release 1.0.1 queries", () => {
    let n = 0

    watchCases(async () => {
      n += 1

      return { store, xpub: `acct-w${n}-${process.pid}`, id: (name) => `${name}-pg${n}` }
    })
  })
})
