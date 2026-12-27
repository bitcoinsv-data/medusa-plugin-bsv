import { MedusaError } from "@medusajs/framework/utils"

import { row, seed, addressAt } from "./helpers"
import { buildShop, DAY, HOUR, MINUTE, output, START, TIP } from "./shop"

afterEach(() => {
  jest.restoreAllMocks()
})

/** The default price lock. */
const LOCK = 10 * MINUTE
/** An address is read for this long: the price lock and the default watchDays. */
const WINDOW = LOCK + 7 * DAY

/** Runs `work` once, just before the next call of `method`: something else happens meanwhile. */
function meanwhile(target: any, method: string, work: () => Promise<unknown>) {
  const own = target[method]

  target[method] = async (...args: unknown[]) => {
    target[method] = own
    await work()

    return await own.apply(target, args)
  }
}

/** The process stops right after the next call that `last` names. Returns what starts it again. */
function stopAfter(store: any, last: (method: string, args: any[]) => boolean) {
  const names = Object.getOwnPropertyNames(Object.getPrototypeOf(store)).filter(
    (name) => name !== "constructor" && typeof store[name] === "function"
  )
  let stopped = false

  for (const name of names) {
    const own = store[name].bind(store)

    store[name] = async (...args: unknown[]) => {
      if (stopped) {
        throw new Error("stopped")
      }

      const result = await own(...args)

      stopped = last(name, args)

      return result
    }
  }

  return () => names.forEach((name) => delete store[name])
}

describe("a new price is set only when nothing was paid at the old one", () => {
  it("keeps the price for a customer who paid just before the end, and takes the payment in full", async () => {
    const shop = buildShop()
    const { address, expected_satoshis } = await shop.open()

    await shop.after(LOCK - 5000)
    // Paid with 4 seconds left, before the job reads again. The rate fell meanwhile.
    shop.chain[address] = [output("tx1", expected_satoshis)]
    shop.setPrice(98_000)
    shop.clock.now += 5000

    const kept = await shop.requote()

    expect(kept.expected_satoshis).toBe(expected_satoshis)
    expect(kept.bsv_price).toBe(100_000)

    shop.chain[address] = [output("tx1", expected_satoshis, TIP - 1)]
    await shop.after(15_000)

    expect(await shop.session()).toMatchObject({
      session_status: "captured",
      underpaid: false,
      paid_fiat: 100,
    })
  })

  it("keeps the price while no data service answers, and renews it once one does", async () => {
    const shop = buildShop()
    const first = await shop.open()

    await shop.after(LOCK - 5000)
    shop.services.down = true
    shop.setPrice(98_000)
    shop.clock.now += 5000

    expect((await shop.requote()).price_locked_until).toBe(first.price_locked_until)

    shop.services.down = false
    shop.clock.now += 15_000

    const renewed = await shop.requote()

    expect(renewed.price_locked_until).toBe(shop.clock.now + LOCK)
    expect(renewed.bsv_price).toBe(98_000)
    expect(renewed.address).toBe(first.address)
  })

  it("keeps the price while the services only answer in part", async () => {
    const shop = buildShop()
    const first = await shop.open()

    shop.services.partial = true
    shop.clock.now += LOCK

    expect((await shop.requote()).price_locked_until).toBe(first.price_locked_until)
  })

  it("renews the price of an address that only holds coins from before it was handed out", async () => {
    const shop = buildShop()

    await shop.pass()

    const { address } = await shop.open()

    shop.chain[address] = [output("old", 5000, TIP - 50)]
    await shop.after(MINUTE)
    shop.clock.now += LOCK

    expect((await shop.requote()).price_locked_until).toBe(shop.clock.now + LOCK)
  })

  it("does not replace the price when the job records a payment while the new price is being read", async () => {
    const shop = buildShop()
    const { address, expected_satoshis } = await shop.open()

    shop.clock.now += LOCK
    shop.rates.getRate.mockImplementation(async () => {
      shop.chain[address] = [output("tx1", expected_satoshis)]
      await shop.pass()

      return { price: 98_000, source: "bananablocks", time: shop.clock.now }
    })

    const kept = await shop.requote()

    expect(kept.expected_satoshis).toBe(expected_satoshis)
    expect(kept.payment_status).toBe(1)
  })
})

describe("the rest of a short payment, sent to the same address", () => {
  /** A session whose first address settled with 60 of 100. */
  const shortShop = async () => {
    const shop = buildShop()
    const { address } = await shop.open()

    shop.chain[address] = [output("tx1", 60_000, TIP - 5)]
    await shop.after(15_000)
    expect(await shop.session()).toMatchObject({ underpaid: true, paid_fiat: 60 })

    return { shop, address }
  }

  it("is counted, and completes the payment", async () => {
    const { shop, address } = await shortShop()

    shop.chain[address].push(output("tx2", 40_000))
    await shop.after(15_000)

    // Seen, and shown to the customer while it confirms.
    expect(await shop.session()).toMatchObject({
      address,
      payment_status: 1,
      seen_satoshis: 100_000,
      session_status: "pending_authorization",
    })

    shop.chain[address][1] = output("tx2", 40_000, TIP - 1)
    await shop.after(15_000)

    expect(await shop.session()).toMatchObject({
      session_status: "captured",
      underpaid: false,
      overpaid: false,
      paid_fiat: 100,
      fiat_amount: 100,
    })
    expect(shop.announced[shop.announced.length - 1]).toBe(address)
  })

  it("is counted too when an address for the remainder was already handed out", async () => {
    const { shop, address } = await shortShop()
    const remainder = await shop.requote()

    expect(remainder).toMatchObject({ payment_status: 0, expected_fiat: 40 })

    shop.chain[address].push(output("tx2", 40_000))
    await shop.after(15_000)

    // The page follows the payment that is on its way, and asks for nothing more.
    expect(await shop.session()).toMatchObject({ address, payment_status: 1, fiat_amount: 100 })
    expect((await shop.requote()).address).toBe(address)

    shop.chain[address][1] = output("tx2", 40_000, TIP - 1)
    await shop.after(15_000)

    expect(await shop.session()).toMatchObject({
      session_status: "captured",
      underpaid: false,
      overpaid: false,
      paid_fiat: 100,
      fiat_amount: 100,
    })
  })

  it("lowers what the remainder address asks for when it covers only a part", async () => {
    const { shop, address } = await shortShop()
    const remainder = await shop.requote()

    shop.chain[address].push(output("tx2", 30_000, TIP - 1))
    await shop.after(15_000)

    expect(await shop.session()).toMatchObject({
      address: remainder.address,
      expected_fiat: 10,
      expected_satoshis: 10_000,
      paid_fiat: 90,
      fiat_amount: 100,
      underpaid: true,
    })

    shop.chain[remainder.address] = [output("tx3", 10_000, TIP + 1)]
    shop.services.tip = TIP + 2
    await shop.after(15_000)

    expect(await shop.session()).toMatchObject({
      session_status: "captured",
      underpaid: false,
      overpaid: false,
      paid_fiat: 100,
    })
  })

  it("never counts the rest without lowering the remainder address, wherever the server stops", async () => {
    const shop = buildShop()
    const { address: first } = await shop.open()

    shop.chain[first] = [output("tx1", 30_000, TIP)]
    shop.services.tip = TIP + 1
    await shop.after(15_000)
    const { address: second } = await shop.requote()

    // The server stops when it is about to write the remainder address.
    const write = shop.store.updateAddress.bind(shop.store)
    const stop = jest.spyOn(shop.store, "updateAddress").mockImplementation(async (address, ...rest) => {
      if (address === second) {
        throw new Error("stopped")
      }

      return await write(address, ...rest)
    })

    shop.chain[first].push(output("tx2", 30_000, TIP + 1))
    shop.services.tip = TIP + 2
    await shop.after(15_000).catch(() => undefined)
    stop.mockRestore()

    // The customer pays the remainder address before anything is asked again.
    shop.chain[second] = [output("tx3", 40_000, TIP + 2)]
    shop.services.tip = TIP + 3
    await shop.after(15_000)
    await shop.after(15_000)

    expect(await shop.session()).toMatchObject({ fiat_amount: 100, session_status: "captured" })
  })

  it("gets an address for what is left when it stays short and none was handed out", async () => {
    const { shop, address } = await shortShop()

    shop.chain[address].push(output("tx2", 30_000, TIP - 1))
    await shop.after(15_000)

    const remainder = await shop.requote()

    expect(remainder.address).not.toBe(address)
    expect(remainder).toMatchObject({ expected_fiat: 10, paid_fiat: 90, fiat_amount: 100 })
  })

  it("keeps the order total to the cent over many part payments", async () => {
    const shop = buildShop()
    let { address } = await shop.open()

    // Each part is worth a fraction of a cent more than its rounded amount.
    for (let part = 0; part < 6; part += 1) {
      shop.chain[address] = [output(`tx${part}`, 10_004, shop.services.tip)]
      shop.services.tip += 2
      await shop.after(15_000)
      ;({ address } = await shop.requote())

      expect((await shop.session()).fiat_amount).toBe(100)
    }
  })

  it("shows Overpaid when the customer paid the rest on both addresses", async () => {
    const { shop, address } = await shortShop()
    const remainder = await shop.requote()

    shop.chain[address].push(output("tx2", 40_000))
    shop.chain[remainder.address] = [output("tx3", 40_000)]
    await shop.after(15_000)
    shop.chain[address][1] = output("tx2", 40_000, TIP - 1)
    shop.chain[remainder.address] = [output("tx3", 40_000, TIP - 1)]
    await shop.after(15_000)

    expect(await shop.session()).toMatchObject({
      session_status: "captured",
      underpaid: false,
      overpaid: true,
      paid_fiat: 140,
      fiat_amount: 100,
    })
  })

  it("is read at every run while the rest is due, and once an hour when the address was paid in full", async () => {
    const { shop, address } = await shortShop()

    expect((await shop.store.getAddress(address))!.next_check_at).toBe(shop.clock.now)

    shop.chain[address].push(output("tx2", 40_000, TIP - 1))
    await shop.after(15_000)

    expect((await shop.store.getAddress(address))!.next_check_at).toBe(shop.clock.now + HOUR)
  })

  it("still sets aside money sent to an address that was paid in full", async () => {
    const shop = buildShop()
    const { address } = await shop.open()

    shop.chain[address] = [output("tx1", 100_000, TIP - 5)]
    await shop.after(15_000)
    shop.chain[address].push(output("tx2", 100_000, TIP - 1))
    await shop.after(HOUR)

    expect((await shop.store.listOutputs([address])).map((item) => item.kind)).toEqual([
      "counted",
      "late",
    ])
    expect(await shop.session()).toMatchObject({ session_status: "captured", paid_fiat: 100 })
  })

  it("loses nothing when the server stops right after the address was opened again", async () => {
    const { shop, address } = await shortShop()

    shop.chain[address].push(output("tx2", 40_000, TIP - 1))
    jest.spyOn(shop.store, "claimOutput").mockRejectedValueOnce(new Error("stopped"))
    await expect(shop.after(15_000)).rejects.toThrow("stopped")
    await shop.after(15_000)

    expect(await shop.session()).toMatchObject({ session_status: "captured", paid_fiat: 100 })
  })
})

describe("a payment the network dropped before it confirmed", () => {
  const dropLines = (shop: ReturnType<typeof buildShop>) =>
    shop.logger.warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("dropped"))

  const seenShop = async () => {
    const shop = buildShop()
    const { address } = await shop.open()

    shop.chain[address] = [output("tx1", 100_000)]
    await shop.after(MINUTE)
    expect((await shop.session()).payment_status).toBe(1)

    return { shop, address }
  }

  it("frees the address after two complete answers without it: the customer gets a new price, the merchant is told", async () => {
    const { shop, address } = await seenShop()

    shop.chain[address] = []
    await shop.after(MINUTE)
    expect((await shop.session()).payment_status).toBe(1)
    await shop.after(MINUTE)
    expect((await shop.session()).payment_status).toBe(1)
    await shop.after(MINUTE)

    expect(await shop.session()).toMatchObject({
      address,
      payment_status: 0,
      seen_satoshis: 0,
      txid: null,
    })
    expect(shop.alerts()).toEqual([{ kind: "payment_dropped", txid: "tx1" }])
    expect(dropLines(shop)).toEqual([
      expect.stringMatching(/^BSV payment session \S+: transaction reverted or dropped, 0\.00100000 BSV \(txid tx1\)\. Order remains unpaid\.$/),
    ])

    shop.setPrice(98_000)
    shop.clock.now += LOCK

    const renewed = await shop.requote()

    expect(renewed.address).toBe(address)
    expect(renewed.price_locked_until).toBe(shop.clock.now + LOCK)

    shop.chain[address] = [output("tx2", renewed.expected_satoshis, TIP - 1)]
    await shop.after(15_000)

    expect(await shop.session()).toMatchObject({ session_status: "captured", paid_fiat: 100 })
    expect(shop.alerts()).toHaveLength(1)
  })

  it("does not say that the order is unpaid when another address completed the payment", async () => {
    const shop = buildShop()
    const { address } = await shop.open()

    shop.chain[address] = [output("tx1", 60_000, TIP - 5)]
    await shop.after(15_000)

    const remainder = await shop.requote()

    // The remainder is sent to both addresses, and only one payment confirms.
    shop.chain[address].push(output("tx2", 40_000, TIP - 1))
    shop.chain[remainder.address] = [output("tx3", 40_000)]
    await shop.after(15_000)
    shop.chain[remainder.address] = []

    for (let run = 0; run < 4; run += 1) {
      await shop.after(MINUTE)
    }

    expect(await shop.session()).toMatchObject({ session_status: "captured", paid_fiat: 100 })
    expect(dropLines(shop)).toEqual([expect.stringMatching(/ BSV \(txid tx3\)\.$/)])
  })

  it.each([
    ["no service answers", (shop: any) => void (shop.services.down = true)],
    ["the services answer in part", (shop: any) => void (shop.services.partial = true)],
    [
      "a service still finds the transaction by its id",
      (shop: any, address: string) => void (shop.byId[address] = [output("tx1", 100_000)]),
    ],
  ])("keeps the payment when %s", async (_name, setUp) => {
    const { shop, address } = await seenShop()

    shop.chain[address] = []
    setUp(shop, address)

    for (let run = 0; run < 10; run += 1) {
      await shop.after(MINUTE)
    }

    expect((await shop.session()).payment_status).toBe(1)
    expect(shop.alerts()).toEqual([])
  })

  it("tells the merchant also when the server stops while it sets the payment aside", async () => {
    const shop = buildShop()
    const { address } = await shop.open()

    shop.chain[address] = [output("tx1", 100_000)]
    await shop.after(15_000)
    shop.chain[address] = []
    await shop.after(15_000)

    // Every write from the change of kind on is lost.
    const change = shop.store.setOutputKind.bind(shop.store)
    const alert = shop.store.claimAlert.bind(shop.store)
    let stopped = false

    shop.store.setOutputKind = async (...args) => {
      await change(...args)
      stopped = true
      throw new Error("stopped")
    }
    shop.store.claimAlert = async (...args) => {
      if (stopped) {
        throw new Error("stopped")
      }

      return await alert(...args)
    }
    await shop.after(2 * MINUTE).catch(() => undefined)
    expect(stopped).toBe(true)
    shop.store.setOutputKind = change
    shop.store.claimAlert = alert

    await shop.after(15_000)
    await shop.after(15_000)

    expect(shop.alerts()).toEqual([{ kind: "payment_dropped", txid: "tx1" }])
    expect(await shop.session()).toMatchObject({ payment_status: 0 })
  })

  it("starts the wait again when the payment is listed in between", async () => {
    const { shop, address } = await seenShop()

    for (let round = 0; round < 3; round += 1) {
      shop.chain[address] = []
      await shop.after(90_000)
      shop.chain[address] = [output("tx1", 100_000)]
      await shop.after(90_000)
    }

    expect((await shop.session()).payment_status).toBe(1)
    expect(shop.alerts()).toEqual([])
  })

  it("counts the payment again when it comes back", async () => {
    const { shop, address } = await seenShop()

    shop.chain[address] = []
    await shop.after(MINUTE)
    await shop.after(3 * MINUTE)
    expect((await shop.session()).payment_status).toBe(0)

    shop.chain[address] = [output("tx1", 100_000)]
    await shop.after(MINUTE)
    expect((await shop.session()).payment_status).toBe(1)

    shop.chain[address] = [output("tx1", 100_000, TIP - 1)]
    await shop.after(MINUTE)
    expect(await shop.session()).toMatchObject({ session_status: "captured", paid_fiat: 100 })
  })

  it("does not hold back the part that did confirm", async () => {
    const { shop, address } = await seenShop()

    shop.chain[address] = [output("tx2", 60_000, TIP - 5)]
    await shop.after(MINUTE)
    await shop.after(3 * MINUTE)

    expect(await shop.session()).toMatchObject({ payment_status: 2, paid_fiat: 60, underpaid: true })
    expect((await shop.requote()).expected_fiat).toBe(40)
  })
})

describe("payments Medusa did not handle", () => {
  const waiting = (count: number, observed: number, emitted: number | null, from = 0) =>
    Array.from({ length: count }, (_, index) =>
      row({
        id: `waiting-${from + index}`,
        derivation_index: from + index,
        idempotency_key: `payses_${from + index}`,
        observed_seq: 1,
        observed_at: observed,
        last_emitted_at: emitted,
        next_check_at: START + DAY,
      })
    )

  it.each([
    ["given up after 3 days", START - 4 * DAY, START - DAY],
    ["announced once an hour", START - 5 * HOUR, START - 10 * MINUTE],
  ])("100 of them, %s, do not hold back a new payment", async (_name, observed, emitted) => {
    const shop = buildShop()

    await seed(shop.store, ...waiting(100, observed, emitted))
    await seed(
      shop.store,
      row({
        id: addressAt(0),
        idempotency_key: "payses_new",
        derivation_index: 500,
        observed_seq: 1,
        observed_at: START - MINUTE,
        last_emitted_at: START - 1000,
        next_check_at: START + DAY,
      })
    )
    await shop.pass()

    expect(shop.announced).toEqual([addressAt(0)])
  })

  it("announces a payment once when it was never announced, however old it is", async () => {
    const shop = buildShop()

    await seed(shop.store, ...waiting(1, START - 5 * DAY, null))
    await shop.pass()
    await shop.after(2 * HOUR)

    expect(shop.announced).toEqual(["waiting-0"])
  })
})

const settles = (_method: string, args: any[]) => JSON.stringify(args).includes('"status":"settled"')

describe("a payment session canceled while its payment is being recorded", () => {
  const told = (shop: ReturnType<typeof buildShop>) => shop.alerts().map(({ kind, txid }) => [kind, txid])
  const cancel = (shop: ReturnType<typeof buildShop>) =>
    shop.provider.deletePayment({ data: { session_id: "payses_1" } } as any)

  it.each([
    ["confirmed", TIP - 5],
    ["not confirmed", null],
  ])("tells the merchant when it was canceled while the job was reading a payment that is %s", async (_name, height) => {
    const shop = buildShop()
    const { address, expected_satoshis } = await shop.open()

    shop.chain[address] = [output("tx1", expected_satoshis, height)]
    meanwhile(shop.store, "listOutputs", () => cancel(shop))
    await shop.after(MINUTE)
    await shop.after(MINUTE)

    expect(await shop.store.getAddress(address)).toMatchObject({ status: "canceled", settled_at: null })
    expect(told(shop)).toEqual([["late_payment", "tx1"]])

    // Not read without end.
    await shop.after(WINDOW + DAY)
    await shop.after(DAY)
    shop.reader.readAddresses.mockClear()
    await shop.after(DAY)
    expect(shop.reader.readAddresses).not.toHaveBeenCalled()
  })

  it("does not cancel the address when the job recorded a payment meanwhile", async () => {
    const shop = buildShop()
    const { address, expected_satoshis } = await shop.open()

    shop.chain[address] = [output("tx1", expected_satoshis, TIP - 5)]
    meanwhile(shop.store, "updateAddress", () => shop.pass())
    shop.clock.now += MINUTE
    await cancel(shop)

    expect(await shop.store.getAddress(address)).toMatchObject({ status: "settled", canceled_at: null })
    expect(await shop.store.hasAlert(`paid_session_deleted:${address}:tx1`)).toBe(true)
  })

  it("closes an address that an earlier version left canceled and in progress", async () => {
    const shop = buildShop()
    const { address, expected_satoshis } = await shop.open()

    shop.chain[address] = [output("tx1", expected_satoshis)]
    await shop.after(MINUTE)
    await shop.store.updateAddress(address, { canceled_at: shop.clock.now })
    await shop.after(MINUTE)

    expect((await shop.store.getAddress(address))!.status).toBe("canceled")
    expect(told(shop)).toEqual([["late_payment", "tx1"]])
  })
})

describe("two runs at the same time", () => {
  it("reads an address at once after a new price, also when the job had read it before", async () => {
    const shop = buildShop()
    const { address } = await shop.open()

    // Older than 3 days: read once an hour. The customer comes back while the job reads.
    shop.clock.now += 4 * DAY
    shop.setPrice(90_000)
    meanwhile(shop.store, "listOutputs", () => shop.requote())
    await shop.pass()

    const { expected_satoshis } = await shop.session()

    shop.chain[address] = [output("tx1", expected_satoshis)]
    await shop.after(15_000)

    expect(await shop.session()).toMatchObject({ payment_status: 1, seen_satoshis: expected_satoshis })
  })

  it("announces a settlement also when another run announced the payment meanwhile", async () => {
    const shop = buildShop()
    const { address, expected_satoshis } = await shop.open()
    const applied = async () => {
      const { observed_seq } = (await shop.store.getAddress(address))!

      await shop.store.updateAddress(address, { applied_seq: observed_seq })
    }

    shop.chain[address] = [output("tx1", expected_satoshis)]
    await shop.after(15_000)
    await applied()
    shop.chain[address] = [output("tx1", expected_satoshis, TIP)]
    shop.services.tip = TIP + 1
    // The first run is slow. The second one finds one confirmation less, and Medusa handles that.
    meanwhile(shop.store, "listOutputs", async () => {
      await shop.pass({ tip: TIP })
      await applied()
    })
    await shop.after(15_000)
    shop.announced.length = 0
    await shop.after(15_000)

    expect((await shop.session()).session_status).toBe("captured")
    expect(shop.announced).toEqual([address])
  })
})

describe("a payment is said to have failed to confirm only when the services say so", () => {
  /** Seen in time, then the server is off for more than a day. */
  const back = async () => {
    const shop = buildShop()
    const { address, expected_satoshis } = await shop.open()

    shop.chain[address] = [output("tx1", expected_satoshis)]
    await shop.after(MINUTE)
    shop.clock.now += DAY + HOUR

    return { shop, address, expected_satoshis }
  }

  it.each([
    ["the chain height", "tip", async () => undefined],
    ["the transaction", "confirmTransactions", async () => Object.assign(new Map(), { silent: new Map() })],
  ])("says nothing when %s could not be read, and takes the payment at the next run", async (_name, method, nothing) => {
    const { shop, address, expected_satoshis } = await back()

    shop.chain[address] = [output("tx1", expected_satoshis, TIP + 1)]
    shop.services.tip = TIP + 150
    ;(shop.reader as any)[method].mockImplementationOnce(nothing)
    await shop.pass()
    expect(shop.alerts()).toEqual([])

    await shop.after(15_000)
    expect(shop.alerts()).toEqual([])
    expect((await shop.session()).session_status).toBe("captured")
  })

  it("waits for a complete answer", async () => {
    const { shop } = await back()

    shop.services.partial = true
    await shop.pass()
    expect(shop.alerts()).toEqual([])

    shop.services.partial = false
    await shop.after(15_000)
    expect(shop.alerts()).toEqual([{ kind: "failed_to_confirm", txid: "tx1" }])
  })

  it("takes the mark away together with the settlement, wherever the server stops", async () => {
    const { shop, address, expected_satoshis } = await back()

    await shop.pass()
    expect(await shop.store.hasAlert("failed_to_confirm:")).toBe(true)

    shop.chain[address] = [output("tx1", expected_satoshis, TIP)]
    shop.services.tip = TIP + 1

    const restart = stopAfter(shop.store, settles)

    await shop.after(15_000).catch(() => undefined)
    restart()
    await shop.after(15_000)

    expect((await shop.session()).session_status).toBe("captured")
    expect(await shop.store.hasAlert("failed_to_confirm:")).toBe(false)
  })
})

describe("the end of the watch", () => {
  it.each([
    ["an open address", false],
    ["a canceled one", true],
  ])("reads %s once more after it ends, so a payment made while the server was off is found", async (_name, canceled) => {
    const shop = buildShop()
    const { address, expected_satoshis } = await shop.open()

    await shop.after(MINUTE)

    if (canceled) {
      await shop.provider.deletePayment({ data: { session_id: "payses_1" } } as any)
    }

    // Off for 3 days, over the end of the watch.
    shop.clock.now += 6 * DAY
    shop.chain[address] = [output("tx1", expected_satoshis, TIP - 3)]
    await shop.after(3 * DAY)

    if (canceled) {
      expect(shop.alerts()).toEqual([{ kind: "late_payment", txid: "tx1" }])
    } else {
      expect((await shop.session()).session_status).toBe("captured")
    }
  })

  it("asks again when the last read got no complete answer, and stops after it did", async () => {
    const shop = buildShop()
    const { address } = await shop.open()
    const reads = async (ms: number) => {
      shop.reader.readAddresses.mockClear()
      await shop.after(ms)

      return shop.reader.readAddresses.mock.calls.flatMap(([watched]) => watched.map((item) => item.address))
    }

    await shop.after(MINUTE)
    shop.services.down = true
    expect(await reads(WINDOW)).toEqual([address])
    shop.services.down = false
    shop.services.partial = true
    expect(await reads(MINUTE)).toEqual([address])
    // Once an hour, not at every run.
    expect(await reads(15_000)).toEqual([])
    shop.services.partial = false
    expect(await reads(HOUR)).toEqual([address])
    expect(await reads(HOUR)).toEqual([])
  })

  it("records the money of the last read before the read is written down", async () => {
    const shop = buildShop()
    const { address, expected_satoshis } = await shop.open()

    await shop.after(WINDOW - 1000)
    shop.chain[address] = [output("tx1", expected_satoshis, TIP - 3)]
    shop.clock.now += 500

    const restart = stopAfter(shop.store, (method) => method === "claimOutput")

    await shop.pass().catch(() => undefined)
    restart()
    await shop.after(MINUTE)

    expect((await shop.session()).session_status).toBe("captured")
  })

  it.each([
    ["already paid", true],
    ["not paid yet, with the services down", false],
  ])("reads the address again when a customer comes back after it ended: %s", async (_name, paid) => {
    const shop = buildShop()
    const { address, expected_satoshis } = await shop.open()
    const pay = () => void (shop.chain[address] = [output("tx1", expected_satoshis, TIP - 3)])

    await shop.after(MINUTE)
    await shop.after(WINDOW)
    shop.clock.now += DAY

    if (paid) {
      pay()
    } else {
      shop.services.down = true
    }

    // The price on the screen stays, so a payment at that price must be found.
    expect((await shop.requote()).expected_satoshis).toBe(expected_satoshis)
    shop.services.down = false
    pay()
    await shop.after(MINUTE)

    expect((await shop.session()).session_status).toBe("captured")
  })
})

describe("a settlement is written in one go", () => {
  it("sets the payments that had not confirmed aside together with it, wherever the server stops", async () => {
    const shop = buildShop()
    const { address, expected_satoshis } = await shop.open()

    shop.chain[address] = [output("tx1", expected_satoshis, TIP - 3), output("tx2", 30_000)]

    const restart = stopAfter(shop.store, settles)

    await shop.after(MINUTE).catch(() => undefined)
    restart()

    const kinds = (await shop.store.listOutputs([address])).map(({ txid, kind }) => [txid, kind])

    expect((await shop.store.getAddress(address))!.paid_satoshis).toBe(expected_satoshis)
    expect(kinds).toEqual([
      ["tx1", "counted"],
      ["tx2", "late"],
    ])
  })
})

describe("one call to the database fails, once", () => {
  /** The next call of `method` fails. */
  const failOnce = (target: any, method: string) =>
    jest.spyOn(target, method).mockRejectedValueOnce(new Error("deadlock detected"))

  /** Until the job sets an unconfirmed payment aside: it is seen, then not listed any more. */
  const drop = async (shop: any, address: string) => {
    shop.chain[address] = []
    await shop.after(MINUTE)
    shop.clock.now += 3 * MINUTE
  }

  it("does not set a dropped payment aside before its alert is stored", async () => {
    const shop = buildShop()
    const { address } = await shop.open()

    shop.chain[address] = [output("tx1", 100_000)]
    await shop.after(MINUTE)
    await drop(shop, address)

    failOnce(shop.store, "claimAlert")
    await expect(shop.pass()).rejects.toThrow("Could not record a BSV payment alert: deadlock detected")
    expect((await shop.store.listOutputs([address]))[0].kind).toBe("counted")
    expect(shop.alerts()).toEqual([])

    await shop.after(15_000)
    expect((await shop.store.listOutputs([address]))[0].kind).toBe("rejected")
    expect(shop.alerts()).toEqual([{ kind: "payment_dropped", txid: "tx1" }])
    expect(shop.notifications).toHaveLength(1)
  })

  it("tells the merchant again when a payment came back and is dropped once more", async () => {
    const shop = buildShop()
    const { address } = await shop.open()

    shop.chain[address] = [output("tx1", 100_000)]
    await shop.after(MINUTE)
    await drop(shop, address)
    await shop.pass()
    expect(shop.notifications).toHaveLength(1)

    // Back, and the first call for it fails.
    shop.chain[address] = [output("tx1", 100_000)]
    failOnce(shop.store, "clearAlert")
    await expect(shop.after(MINUTE)).rejects.toThrow("deadlock detected")
    await shop.after(15_000)
    expect((await shop.store.listOutputs([address]))[0].kind).toBe("counted")

    await drop(shop, address)
    await shop.pass()
    expect(shop.alerts()).toHaveLength(2)
    expect(shop.notifications).toHaveLength(2)
  })

  it("tells the merchant again when the payment came back before it was set aside", async () => {
    const shop = buildShop()
    const { address } = await shop.open()

    shop.chain[address] = [output("tx1", 100_000)]
    await shop.after(MINUTE)
    await drop(shop, address)

    // The alert is stored and sent, and the next call fails. Then the payment is back.
    failOnce(shop.store, "setOutputKind")
    await expect(shop.pass()).rejects.toThrow("deadlock detected")
    expect(shop.notifications).toHaveLength(1)
    shop.chain[address] = [output("tx1", 100_000)]
    await shop.after(15_000)
    expect((await shop.store.listOutputs([address]))[0].kind).toBe("counted")

    await drop(shop, address)
    await shop.pass()
    expect(shop.notifications).toHaveLength(2)
  })

  it("lets an unpaid payment session be deleted without reading it again", async () => {
    const shop = buildShop()
    const { address } = await shop.open()

    // The first read of the outputs is the one that decides.
    const reads = jest.spyOn(shop.store, "listOutputs")

    await shop.provider.deletePayment({ data: { session_id: "payses_1" } } as any)
    expect(reads).toHaveBeenCalledTimes(1)
    expect((await shop.store.getAddress(address))!.status).toBe("canceled")
  })

  it("reads a canceled address once more when the alert of its last read was not stored", async () => {
    const shop = buildShop()
    const { address } = await shop.open()

    await shop.after(MINUTE)
    await shop.provider.deletePayment({ data: { session_id: "payses_1" } } as any)
    shop.chain[address] = [output("tx1", 100_000, TIP)]
    shop.services.tip = TIP + 3

    failOnce(shop.store, "claimAlert")
    // The first read after the end of the watch, which would be the last one.
    await expect(shop.after(8 * DAY)).rejects.toThrow("Could not record a BSV payment alert")
    expect(shop.alerts()).toEqual([])

    await shop.after(15_000)
    expect(shop.alerts()).toEqual([{ kind: "late_payment", txid: "tx1" }])
    expect(shop.notifications).toHaveLength(1)
  })

  it("does not let a payment session be deleted when the alert about its payment was not stored", async () => {
    const shop = buildShop()
    const { address } = await shop.open()
    const input = { data: { session_id: "payses_1" } } as any

    shop.chain[address] = [output("tx1", 100_000)]
    await shop.after(MINUTE)

    failOnce(shop.store, "claimAlert")
    await expect(shop.provider.deletePayment(input)).rejects.toThrow("Could not record a BSV payment alert")

    await shop.provider.deletePayment(input)
    expect(await shop.store.hasAlert(`paid_session_deleted:${address}:tx1`)).toBe(true)
  })

  describe("the payment session in Medusa", () => {
    const seen = async () => {
      const shop = buildShop()
      const { address } = await shop.open()

      shop.container.paymentSessionService.list.mockResolvedValue([
        { id: "payses_1", data: { address } },
      ])
      shop.chain[address] = [output("tx1", 100_000)]
      await shop.after(MINUTE)

      const before = (await shop.store.getAddress(address))!.observed_seq
      const event = () => shop.provider.getWebhookActionAndData({ data: { address } } as any)

      return { shop, address, before, event }
    }

    it("is written later when it could not be written now: the order is placed, and the payment is announced again", async () => {
      const { shop, address, before, event } = await seen()

      failOnce(shop.container.paymentSessionService, "update")
      expect(await event()).toMatchObject({ action: "pending_authorization" })
      expect((await shop.store.getAddress(address))!.observed_seq).toBe(before + 1)

      // What the subscriber writes: it applied what it had seen when it started.
      await shop.store.updateAddress(address, { applied_seq: before })
      shop.announced.length = 0
      await shop.after(15_000)
      expect(shop.announced).toEqual([address])

      await event()
      expect((await shop.store.getAddress(address))!.observed_seq).toBe(before + 1)
    })

    it("is written again when the payment was confirmed while the older state was written", async () => {
      const { shop, address, before, event } = await seen()
      const { update } = shop.container.paymentSessionService
      const written: any[] = []

      update.mockImplementation(async ({ data }: any) => void written.push(data.payment_status))
      update.mockImplementationOnce(async ({ data }: any) => {
        // The job sees the confirmation, and its event is handled first.
        shop.chain[address] = [output("tx1", 100_000, TIP - 5)]
        await shop.after(15_000)
        expect(await event()).toMatchObject({ action: "captured" })
        await shop.store.updateAddress(address, { applied_seq: before + 1 })
        written.push(data.payment_status)
      })
      await event()
      expect(written).toEqual([2, 1])

      shop.announced.length = 0
      await shop.after(15_000)
      expect(shop.announced).toEqual([address])
      await event()
      expect(written).toEqual([2, 1, 2])
    })

    it("is not waited for when it was deleted", async () => {
      const { shop, address, before, event } = await seen()

      shop.container.paymentSessionService.update.mockRejectedValue(
        new MedusaError(MedusaError.Types.NOT_FOUND, 'PaymentSession with id "payses_1" not found')
      )
      await event()

      expect((await shop.store.getAddress(address))!.observed_seq).toBe(before)
    })
  })
})
