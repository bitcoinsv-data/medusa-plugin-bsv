import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { BsvStore } from "../../../../modules/bsv-payment/store"
import { MockElectrum, startElectrum } from "../../utils/chain/__tests__/mock-electrum"
import { scripthashForAddress } from "../../utils/xpub"
import { listenLeaseId, ListenerDeps, PaymentListener } from "../listener"
import { account, addressAt, row, seed } from "./helpers"

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean | Promise<boolean>, timeout = 5000, label = "condition") {
  const deadline = Date.now() + timeout

  while (Date.now() < deadline) {
    if (await check()) {
      return
    }

    await wait(10)
  }

  throw new Error(`Timed out waiting for ${label}`)
}

const logger = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() })
const sh = (index: number) => scripthashForAddress(addressAt(index))
const PROVIDER = "bsv_bsv"
const FAST = {
  leaseRenewMs: 40,
  leaseTtlMs: 400,
  syncMs: 40,
  checkDelayMs: 60,
  batchPauseMs: 1,
  allowancePauseMs: 400,
  failoverMs: 150,
}

describe("PaymentListener", () => {
  let electrum: MockElectrum
  let store: MemoryStore
  let listeners: PaymentListener[]
  let checks: { addresses: string[]; tip: number | undefined }[]

  const make = (overrides: Partial<ListenerDeps> = {}, target: BsvStore = store) => {
    const listener = new PaymentListener({
      provider: PROVIDER,
      xpubId: account.id,
      servers: [electrum.url],
      maxSubscriptions: 1000,
      store: target,
      logger: logger(),
      check: async (addresses, tip) => {
        checks.push({ addresses, tip })
      },
      timing: FAST,
      client: { backoffMinMs: 10, backoffMaxMs: 40, pingIntervalMs: 60_000 },
      ...overrides,
    })

    listeners.push(listener)

    return listener
  }

  const active = (index: number, overrides = {}) =>
    row({
      id: addressAt(index),
      derivation_index: index,
      idempotency_key: `k${index}`,
      status: "in_progress",
      next_check_at: Date.now() + 600_000,
      ...overrides,
    })

  beforeEach(async () => {
    electrum = await startElectrum()
    store = new MemoryStore()
    listeners = []
    checks = []
  })

  afterEach(async () => {
    await Promise.all(listeners.map((listener) => listener.stop()))
    await electrum.close()
  })

  it("takes the lease when it is free, opens one link and follows the active rows", async () => {
    await seed(store, active(0), active(1, { status: "new" }), active(2, { status: "settled", settled_at: Date.now() }))

    const listener = make()

    await listener.ensure()
    await until(() => electrum.followed.size === 2)
    await until(() => listener.tip === 977_768, 5000, "tip from the header subscription")

    expect(listener.isHolding).toBe(true)
    expect(electrum.connections).toBe(1)
    expect(electrum.followed).toEqual(new Set([sh(0), sh(1)]))
    expect(electrum.requests.some((item) => item.method === "server.version")).toBe(true)
    expect(electrum.requests.some((item) => item.method === "blockchain.headers.subscribe")).toBe(true)
    expect(listener.tip).toBe(977_768)
    expect(listener.client?.connected).toBe(true)
  })

  it("follows a row that appears later, and in paced batches of fifty", async () => {
    const listener = make({ timing: { ...FAST, syncMs: 30 } })

    await listener.ensure()
    await wait(100)
    expect(electrum.followed.size).toBe(0)

    for (let index = 0; index < 120; index += 1) {
      await seed(store, active(index))
    }

    await until(() => electrum.followed.size === 120)

    const subscribes = electrum.requests.filter((item) => item.method === "blockchain.scripthash.subscribe")

    expect(subscribes).toHaveLength(120)
    expect(subscribes.every((item) => item.batch)).toBe(true)
  })

  it("does nothing while another process holds the lease, and takes it when that one's lease runs out", async () => {
    await seed(store, active(0))
    await store.acquireNamedLease(listenLeaseId(PROVIDER), "someone-else", 300, Date.now())

    const listener = make()

    await listener.ensure()
    expect(listener.isHolding).toBe(false)
    expect(electrum.connections).toBe(0)

    await wait(350)
    await listener.ensure()
    expect(listener.isHolding).toBe(true)
    await until(() => electrum.connections === 1)
  })

  it("renews the lease from its own timer, not from job runs", async () => {
    await seed(store, active(0))

    const listener = make()

    await listener.ensure()

    const first = (await store.getWindow(listenLeaseId(PROVIDER)))!.until!

    await wait(250)

    const later = (await store.getWindow(listenLeaseId(PROVIDER)))!.until!

    expect(later).toBeGreaterThan(first)
    expect(listener.isHolding).toBe(true)

    // The lease would have run out twice over without renewal.
    await wait(450)
    expect(await store.acquireNamedLease(listenLeaseId(PROVIDER), "intruder", 400, Date.now())).toBe(false)
  })

  it("closes its link the moment a renewal fails", async () => {
    await seed(store, active(0))

    const onLink = jest.fn()
    const listener = make({ onLink })

    await listener.ensure()
    await until(() => electrum.followed.size === 1)

    // Another holder takes the lease over.
    store.windows.set(listenLeaseId(PROVIDER), {
      id: listenLeaseId(PROVIDER),
      used: 0,
      until: Date.now() + 60_000,
      value: "someone-else",
    })

    await until(() => !listener.isHolding)
    await until(() => electrum.followed.size === 0, 2000, "the link to close")
    expect(onLink).toHaveBeenLastCalledWith(undefined)
    expect(listener.client).toBeUndefined()
  })

  it("lets go of the link when the lease cannot be renewed for its whole length", async () => {
    await seed(store, active(0))

    const failing: BsvStore = Object.create(store)
    let broken = false

    failing.acquireNamedLease = async (...args: Parameters<BsvStore["acquireNamedLease"]>) => {
      if (broken) {
        throw new Error("database down")
      }

      return store.acquireNamedLease(...args)
    }

    const listener = make({}, failing)

    await listener.ensure()
    await until(() => electrum.followed.size === 1)
    broken = true
    await until(() => !listener.isHolding, 3000, "the lease to be given up")
  })

  it("gives five identical notices in a moment one check, and a repeat of the same status none", async () => {
    await seed(store, active(0), active(1))
    electrum.statuses.set(sh(0), "aa")

    const listener = make()

    await listener.ensure()
    await until(() => electrum.followed.size === 2)
    // The first look at a script that already has a status is a check by itself.
    await until(() => checks.length === 1)
    await wait(100)
    checks.length = 0
    await store.updateAddress(addressAt(0), { next_check_at: Date.now() + 600_000 })

    for (let count = 0; count < 5; count += 1) {
      electrum.notify("blockchain.scripthash.subscribe", [sh(1), "bb"])
    }

    await until(() => checks.length >= 1)
    await wait(200)

    expect(checks).toHaveLength(1)
    expect(checks[0].addresses).toEqual([addressAt(1)])
    expect((await store.getAddress(addressAt(1)))!.next_check_at).toBe(0)
    expect((await store.getAddress(addressAt(0)))!.next_check_at).toBeGreaterThan(0)

    electrum.notify("blockchain.scripthash.subscribe", [sh(1), "bb"])
    await wait(250)
    expect(checks).toHaveLength(1)
  })

  it("joins notices of different rows into one check", async () => {
    await seed(store, active(0), active(1), active(2))

    const listener = make()

    await listener.ensure()
    await until(() => electrum.followed.size === 3)

    electrum.notify("blockchain.scripthash.subscribe", [sh(0), "x1"])
    electrum.notify("blockchain.scripthash.subscribe", [sh(2), "x2"])
    await until(() => checks.length >= 1)
    await wait(150)

    expect(checks).toHaveLength(1)
    expect([...checks[0].addresses].sort()).toEqual([addressAt(0), addressAt(2)].sort())
  })

  it("ignores a notice for a script it does not follow", async () => {
    await seed(store, active(0))

    const listener = make()

    await listener.ensure()
    await until(() => electrum.followed.size === 1)
    electrum.notify("blockchain.scripthash.subscribe", [sh(7), "zz"])
    await wait(200)

    expect(checks).toHaveLength(0)
  })

  it("after a reconnect follows everything again and nudges only the row whose status changed", async () => {
    await seed(store, active(0), active(1), active(2))
    electrum.statuses.set(sh(0), "s0")
    electrum.statuses.set(sh(1), "s1")

    const listener = make()

    await listener.ensure()
    await until(() => electrum.followed.size === 3)
    // The first look at scripts that already have a status checks them.
    await until(() => checks.length >= 1)
    await wait(150)
    checks.length = 0
    // Put the rows back to their normal pace so a nudge is visible.
    for (const index of [0, 1, 2]) {
      await store.updateAddress(addressAt(index), { next_check_at: Date.now() + 600_000 })
    }

    // Something happened to script 1 while the link was down.
    electrum.statuses.set(sh(1), "s1-changed")
    electrum.dropLinks()

    await until(() => electrum.connections === 2, 4000, "the reconnect")
    await until(() => checks.length >= 1)
    await wait(150)

    expect(checks.flatMap((item) => item.addresses)).toEqual([addressAt(1)])
    expect((await store.getAddress(addressAt(1)))!.next_check_at).toBe(0)
    expect((await store.getAddress(addressAt(0)))!.next_check_at).toBeGreaterThan(0)
    expect((await store.getAddress(addressAt(2)))!.next_check_at).toBeGreaterThan(0)
    expect(electrum.followed.size).toBe(3)
  })

  it("nudges a row whose status is not empty when this process has never followed it", async () => {
    await seed(store, active(0), active(1))
    electrum.statuses.set(sh(0), "already-there")

    const listener = make()

    await listener.ensure()
    await until(() => checks.length >= 1)

    expect(checks[0].addresses).toEqual([addressAt(0)])
    expect((await store.getAddress(addressAt(1)))!.next_check_at).toBeGreaterThan(0)
  })

  it("on a new block nudges the rows in progress, not the new ones, and hands over the height", async () => {
    await seed(store, active(0), active(1, { status: "new" }), active(2))

    const listener = make()

    await listener.ensure()
    await until(() => electrum.followed.size === 3)
    expect(checks).toHaveLength(0)

    electrum.notify("blockchain.headers.subscribe", [{ height: 977_769, hex: "00" }])
    await until(() => checks.length >= 1)

    expect([...checks[0].addresses].sort()).toEqual([addressAt(0), addressAt(2)].sort())
    expect(checks[0].tip).toBe(977_769)
    expect((await store.getAddress(addressAt(1)))!.next_check_at).toBeGreaterThan(0)
    expect(listener.tip).toBe(977_769)
  })

  it("finds a block that came while the link was down", async () => {
    await seed(store, active(0))

    const listener = make()

    await listener.ensure()
    await until(() => electrum.followed.size === 1)

    electrum.state.height = 977_770
    electrum.dropLinks()
    await until(() => electrum.connections === 2, 4000, "the reconnect")
    await until(() => checks.length >= 1)

    expect(checks[0].addresses).toEqual([addressAt(0)])
    expect(checks[0].tip).toBe(977_770)
  })

  it("never writes the ledger, an order or a payment: only the lease and the row's place in line", async () => {
    await seed(store, active(0), active(1))
    electrum.statuses.set(sh(0), "a")

    const used = new Set<string>()
    const spy: BsvStore = new Proxy(store, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver)

        if (typeof value === "function" && typeof property === "string") {
          return (...args: unknown[]) => {
            used.add(property)

            return value.apply(target, args)
          }
        }

        return value
      },
    })
    const listener = make({}, spy)

    await listener.ensure()
    await until(() => checks.length >= 1)
    electrum.notify("blockchain.scripthash.subscribe", [sh(1), "b"])
    electrum.notify("blockchain.headers.subscribe", [{ height: 977_800, hex: "00" }])
    await wait(300)
    await listener.stop()

    // getWindow reads the shared ElectrumR pause.
    expect([...used].sort()).toEqual(
      ["acquireNamedLease", "activeAddresses", "getWindow", "nudge", "releaseNamedLease"].sort()
    )
  })

  it("stops following rows that are no longer active, and unfollows at the server only from protocol 1.4.2", async () => {
    await seed(store, active(0), active(1))

    const listener = make()

    await listener.ensure()
    await until(() => electrum.followed.size === 2)
    await store.updateAddress(addressAt(1), { status: "settled", settled_at: Date.now() })
    await until(() => listener.followedCount === 1)
    // Protocol 1.4: no unsubscribe exists, so the server keeps it and its notices are ignored.
    expect(electrum.requests.some((item) => item.method === "blockchain.scripthash.unsubscribe")).toBe(false)
    electrum.notify("blockchain.scripthash.subscribe", [sh(1), "late"])
    await wait(150)
    expect(checks).toHaveLength(0)
    await listener.stop()

    electrum.state.protocol = "1.4.2"
    electrum.requests.length = 0
    store.windows.clear()
    await store.updateAddress(addressAt(1), { status: "in_progress", settled_at: null })

    const second = make()

    await second.ensure()
    await until(() => second.followedCount === 2)
    await store.updateAddress(addressAt(1), { status: "settled", settled_at: Date.now() })
    await until(() => electrum.requests.some((item) => item.method === "blockchain.scripthash.unsubscribe"))
    expect(electrum.followed.has(sh(1))).toBe(false)
  })

  it("follows at most the number set, rows in progress first", async () => {
    await seed(
      store,
      active(0, { status: "new" }),
      active(1, { status: "new" }),
      active(2),
      active(3)
    )

    const listener = make({ maxSubscriptions: 2 })

    await listener.ensure()
    await until(() => electrum.followed.size === 2)
    await wait(150)

    expect(electrum.followed).toEqual(new Set([sh(2), sh(3)]))
  })

  it("pauses when the server says the allowance is used up, and never asks in a loop", async () => {
    await seed(store, active(0), active(1))
    electrum.fail.set("blockchain.scripthash.subscribe", { code: -32000, message: "Rate limit exceeded" })

    const target = logger()
    const listener = make({ logger: target })

    await listener.ensure()
    await until(() =>
      target.debug.mock.calls.some(([text]) =>
        String(text) === `Error while connecting to WebSocket of ElectrumR (${electrum.url}): Rate limit exceeded`
      )
    )
    expect(target.warn).not.toHaveBeenCalled()
    await wait(250)

    const attempts = electrum.requests.filter((item) => item.method === "blockchain.scripthash.subscribe")

    // One message went out, then silence for the pause.
    expect(attempts.length).toBeLessThanOrEqual(2)
    expect(listener.isHolding).toBe(true)

    // After the pause it asks again, and then follows.
    electrum.fail.clear()
    await until(() => electrum.followed.size === 2, 3000, "the subscriptions after the pause")
  })

  it("tries the next server when the first stays unreachable, and the live link it has is reported to readers", async () => {
    await seed(store, active(0))

    const second = await startElectrum()
    const onLink = jest.fn()
    const url = electrum.url

    await electrum.close()

    const listener = make({ servers: [url, second.url], onLink })

    try {
      await listener.ensure()
      await until(() => second.followed.size === 1, 4000, "the second server")
      expect(onLink).toHaveBeenCalledWith(expect.objectContaining({ url: second.url }))
    } finally {
      await listener.stop()
      await second.close()
      // afterEach closes the first mock a second time.
      electrum = await startElectrum()
    }
  })

  it("keeps trying after the server was unreachable at the start, and the job run is not blocked", async () => {
    await seed(store, active(0))

    const port = electrum.port

    await electrum.close()

    const target = logger()
    const listener = make({ servers: [`ws://127.0.0.1:${port}`], logger: target })

    await listener.ensure()
    expect(listener.isHolding).toBe(true)
    await until(
      () =>
        target.warn.mock.calls.some(([text]) =>
          String(text).startsWith(`Error while connecting to WebSocket of ElectrumR (ws://127.0.0.1:${port}): `)
        ),
      5000,
      "the warning"
    )

    electrum = await startElectrum(port)
    await until(() => electrum.followed.size === 1, 5000, "the link to come up by itself")
    expect(target.info).toHaveBeenCalledWith(`Connected to WebSocket of ElectrumR (ws://127.0.0.1:${port})`)
  })

  describe("following the newest block", () => {
    it("tries the block subscription again at later syncs until it works, and hands over no tip meanwhile", async () => {
      await seed(store, active(0))
      electrum.fail.set("blockchain.headers.subscribe", { code: 2, message: "busy" })

      const listener = make()

      await listener.ensure()
      await until(() => electrum.followed.size === 1)
      await until(
        () => electrum.requests.filter((item) => item.method === "blockchain.headers.subscribe").length >= 2,
        3000,
        "a second try"
      )
      expect(listener.tip).toBeUndefined()

      electrum.notify("blockchain.scripthash.subscribe", [sh(0), "paid"])
      await until(() => checks.length >= 1)
      expect(checks[0].tip).toBeUndefined()

      electrum.fail.delete("blockchain.headers.subscribe")
      await until(() => listener.tip === 977_768, 3000, "the block subscription")

      checks.length = 0
      electrum.notify("blockchain.scripthash.subscribe", [sh(0), "paid again"])
      await until(() => checks.length >= 1)
      expect(checks[0].tip).toBe(977_768)
    })

    it("does not hand over the old link's tip after a reconnect until blocks are followed again", async () => {
      await seed(store, active(0))

      const listener = make()

      await listener.ensure()
      await until(() => listener.tip === 977_768)

      electrum.fail.set("blockchain.headers.subscribe", { code: 2, message: "busy" })
      electrum.dropLinks()
      await until(() => electrum.connections === 2, 4000, "the reconnect")
      await until(() => electrum.followed.size === 1)
      expect(listener.tip).toBeUndefined()

      electrum.notify("blockchain.scripthash.subscribe", [sh(0), "paid"])
      await until(() => checks.length >= 1)
      expect(checks.every((item) => item.tip === undefined)).toBe(true)

      // Blocks are followed again, and one came while the line was away.
      electrum.state.height = 977_770
      electrum.fail.delete("blockchain.headers.subscribe")
      await until(() => listener.tip === 977_770, 3000, "the block subscription")
      await until(() => checks.some((item) => item.tip === 977_770))
    })

    it("forgets the tip when it lets go of the line", async () => {
      await seed(store, active(0))

      const listener = make()

      await listener.ensure()
      await until(() => listener.tip === 977_768)
      await listener.stop()

      expect((listener as any).tip_).toBeUndefined()
      expect(listener.tip).toBeUndefined()
    })
  })

  it("after failing over, a later outage on the second server is logged again and fails back to the first", async () => {
    await seed(store, active(0))

    const second = await startElectrum()
    const port = electrum.port
    const target = logger()
    const lost = () =>
      target.warn.mock.calls.filter(([text]) => /^Disconnected from WebSocket of ElectrumR \(ws:\/\/127\.0\.0\.1:\d+\)$/.test(String(text))).length
    const listener = make({ servers: [electrum.url, second.url], logger: target })

    try {
      await listener.ensure()
      await until(() => electrum.followed.size === 1)

      // The first server goes away and stays away: the line moves to the second.
      await electrum.close()
      await until(() => lost() === 1, 3000, "the first outage line")
      await until(() => second.followed.size === 1, 5000, "the second server")

      // The first comes back; later the second goes away.
      electrum = await startElectrum(port)
      await second.close()
      await until(() => lost() === 2, 3000, "the second outage line")
      await until(() => electrum.followed.size === 1, 5000, "the first server again")
      expect(listener.client?.url).toBe(`ws://127.0.0.1:${port}`)
    } finally {
      await listener.stop()
      await second.close().catch(() => undefined)
    }
  })

  it("an error while opening the link in the background is logged, never left unhandled", async () => {
    const target = logger()
    const unhandled = jest.fn()

    process.on("unhandledRejection", unhandled)

    try {
      const listener = make({
        logger: target,
        onLink: (client) => {
          if (client) {
            throw new Error("boom")
          }
        },
      })

      await listener.ensure()
      await until(() =>
        target.debug.mock.calls.some(([text]) =>
          /^Error while connecting to WebSocket of ElectrumR \(ws:\/\/127\.0\.0\.1:\d+\): boom$/.test(String(text))
        )
      )
      expect(target.warn).not.toHaveBeenCalled()
      await wait(50)
      expect(unhandled).not.toHaveBeenCalled()
    } finally {
      process.off("unhandledRejection", unhandled)
    }
  })

  describe("one pause for the whole ElectrumR session", () => {
    it("a refusal the line meets pauses the reads too", async () => {
      await seed(store, active(0))
      electrum.fail.set("blockchain.scripthash.subscribe", { code: -32000, message: "Rate limit exceeded" })

      const listener = make()

      await listener.ensure()
      await until(async () => Boolean(await store.getWindow("cooldown:electrumr")), 3000, "the shared pause")

      const until_ = (await store.getWindow("cooldown:electrumr"))!.until!

      expect(until_).toBeGreaterThan(Date.now())
      expect(until_).toBeLessThanOrEqual(Date.now() + FAST.allowancePauseMs)
    })

    it("a refusal the reads met pauses the line's subscriptions, not its link", async () => {
      await store.setWindow("cooldown:electrumr", { until: Date.now() + 500 })
      await seed(store, active(0))

      const listener = make()

      await listener.ensure()
      await until(() => electrum.connections === 1)
      await wait(250)
      expect(electrum.requests.some((item) => item.method === "blockchain.scripthash.subscribe")).toBe(false)
      expect(electrum.requests.some((item) => item.method === "blockchain.headers.subscribe")).toBe(false)
      expect(listener.client?.connected).toBe(true)

      await until(() => electrum.followed.size === 1, 3000, "the subscriptions after the pause")
    })
  })

  it("stop releases the lease, so the next job run anywhere can take it", async () => {
    await seed(store, active(0))

    const listener = make()

    await listener.ensure()
    await until(() => electrum.followed.size === 1)
    await listener.stop()

    expect(await store.acquireNamedLease(listenLeaseId(PROVIDER), "next", 60_000, Date.now())).toBe(true)
  })
})
