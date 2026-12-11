import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"

import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { MockElectrum, startElectrum } from "../../utils/chain/__tests__/mock-electrum"
import { scripthashForAddress } from "../../utils/xpub"
import { addressAt, row, seed, XPUB } from "./helpers"

const mockStore: { current?: MemoryStore } = {}

jest.mock("../runtime", () => ({
  bindContainer: jest.fn(),
  sharedStore: () => mockStore.current,
}))

import { ensureListener, stopListeners } from "../live"
import { CHECK_LEASE_MS, withCheckLease } from "../provider-run"

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean, timeout = 5000) {
  const deadline = Date.now() + timeout

  while (Date.now() < deadline) {
    if (check()) {
      return
    }

    await wait(10)
  }

  throw new Error("Timed out")
}

describe("withCheckLease", () => {
  it("runs the work under the check lease and frees it after", async () => {
    const store = new MemoryStore()
    let during = false

    expect(
      await withCheckLease(store, async () => {
        during = !(await store.acquireLease("other", CHECK_LEASE_MS, Date.now()))
      })
    ).toBe(true)
    expect(during).toBe(true)
    expect(await store.acquireLease("next", CHECK_LEASE_MS, Date.now())).toBe(true)
  })

  it("tries again every half second and gives up after ten, leaving the rows to the sweep", async () => {
    const store = new MemoryStore()
    const slept: number[] = []

    await store.acquireLease("sweep", CHECK_LEASE_MS, Date.now())

    const work = jest.fn()
    const ran = await withCheckLease(store, work, {
      sleep: async (ms) => {
        slept.push(ms)
      },
      waitMs: 600,
    })

    expect(ran).toBe(false)
    expect(work).not.toHaveBeenCalled()
    expect(slept.every((ms) => ms === 500)).toBe(true)
  })

  it("takes the lease once the sweep lets go", async () => {
    const store = new MemoryStore()

    await store.acquireLease("sweep", CHECK_LEASE_MS, Date.now())

    const work = jest.fn()
    let tries = 0
    const ran = await withCheckLease(store, work, {
      sleep: async () => {
        tries += 1

        if (tries === 2) {
          await store.releaseLease("sweep")
        }
      },
    })

    expect(ran).toBe(true)
    expect(work).toHaveBeenCalledTimes(1)
  })

  it("frees the lease when the work throws", async () => {
    const store = new MemoryStore()

    await expect(
      withCheckLease(store, async () => {
        throw new Error("boom")
      })
    ).rejects.toThrow("boom")
    expect(await store.acquireLease("next", CHECK_LEASE_MS, Date.now())).toBe(true)
  })
})

describe("ensureListener", () => {
  let electrum: MockElectrum

  const container = () => {
    const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }
    const registry: Record<string, unknown> = {
      [ContainerRegistrationKeys.LOGGER]: logger,
      [Modules.EVENT_BUS]: { emit: jest.fn() },
      [Modules.PAYMENT]: { options: {} },
    }

    return { container: { resolve: (key: string) => registry[key] } as any, logger }
  }

  beforeEach(async () => {
    electrum = await startElectrum()
    mockStore.current = new MemoryStore()
  })

  afterEach(async () => {
    await stopListeners()
    await electrum.close()
  })

  it("does nothing when the live line is off", async () => {
    const { container: c } = container()

    await ensureListener(c, { hookName: "bsv_off", options: { xpub: XPUB, electrum: false } })
    expect(electrum.connections).toBe(0)
    expect(await mockStore.current!.getWindow("lease:listen:bsv_off")).toBeUndefined()
  })

  it("opens one link however often the job asks, follows the active rows, and checks a notified row", async () => {
    const { container: c } = container()
    const store = mockStore.current!

    await seed(store, row({ id: addressAt(0), status: "in_progress", next_check_at: Date.now() + 600_000 }))

    const provider = { hookName: "bsv_on", options: { xpub: XPUB, electrum: { servers: [electrum.url] } } }

    await ensureListener(c, provider)
    await ensureListener(c, provider)
    await ensureListener(c, provider)
    await until(() => electrum.followed.size === 1)

    expect(electrum.connections).toBe(1)
    expect(electrum.followed.has(scripthashForAddress(addressAt(0)))).toBe(true)
    expect((await store.getWindow("lease:listen:bsv_on"))!.value).toEqual(expect.any(String))

    // A notice makes the row first in line, and the targeted check then takes
    // the check lease and reads it (the services here are unreachable, so the
    // row stays first in line).
    electrum.notify("blockchain.scripthash.subscribe", [scripthashForAddress(addressAt(0)), "ff"])
    await until(() => electrum.requests.some((item) => item.method === "blockchain.scripthash.get_history"), 8000)
    expect(electrum.requests.filter((item) => item.method === "server.version")).toHaveLength(1)
    // The check releases its lease once it is done.
    let free = false
    for (const end = Date.now() + 8000; !free && Date.now() < end; ) {
      free = await store.acquireLease("next", CHECK_LEASE_MS, Date.now())
      if (!free) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
    }
    expect(free).toBe(true)
  })
})
