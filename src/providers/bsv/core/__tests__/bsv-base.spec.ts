import { PaymentActions, PaymentSessionStatus } from "@medusajs/framework/utils"

import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { electrumFor } from "../settings"
import { PriceUnavailableError } from "../../utils/rates"
import BsvProviderService from "../../services/bsv-provider"
import { BsvOptions, BsvPaymentData, BsvPaymentStatus } from "../../types"
import {
  account,
  addressAt,
  baseOptions,
  buildProvider,
  buildRates,
  buildReader,
  OTHER_XPUB,
  countOutput,
  row,
  seed,
  sessionInput,
  settledRow,
  XPUB,
} from "./helpers"
import { BITAILS, mockFetch, reader as buildChainReader, WOC } from "../../utils/chain/__tests__/helpers"

const NEXT = () => addressAt(1)

describe("BsvProviderService", () => {
  describe("validateOptions", () => {
    it("requires an xpub", () => {
      expect(() =>
        BsvProviderService.validateOptions({} as BsvOptions)
      ).toThrow(/xpub is required/)
    })

    it("refuses a private key without repeating it", () => {
      const xprv =
        "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi"

      try {
        BsvProviderService.validateOptions({ xpub: xprv })
        throw new Error("should have thrown")
      } catch (error) {
        expect((error as Error).message).toMatch(/not the private key/)
        expect((error as Error).message).not.toContain(xprv)
      }
    })

    it("refuses a key that is not valid", () => {
      expect(() =>
        BsvProviderService.validateOptions({ xpub: "xpub123" })
      ).toThrow(/not valid/)
    })

    it("refuses a key that is not an account key", () => {
      expect(() =>
        BsvProviderService.validateOptions({
          xpub: "xpub68Gmy5EdvgibQVfPdqkBBCHxA5htiqg55crXYuXoQRKfDBFA1WEjWgP6LHhwBZeNK1VTsfTFUHCdrfp1bgwQ9xv5ski8PX9rL2dZXvgGDnw",
        })
      ).toThrow(/depth/)
    })

    it("accepts a good key", () => {
      expect(() => BsvProviderService.validateOptions(baseOptions)).not.toThrow()
    })

    it("rejects a confirmation threshold above the final count", () => {
      expect(() =>
        BsvProviderService.validateOptions({ ...baseOptions, confirmations: 3 as never })
      ).toThrow(/must be 1 or 2/)
    })

    it("refuses 0 confirmations", () => {
      expect(() =>
        BsvProviderService.validateOptions({ ...baseOptions, confirmations: 0 as never })
      ).toThrow(/must be 1 or 2/)
    })

    it("rejects a tolerance outside of 0-1", () => {
      expect(() =>
        BsvProviderService.validateOptions({ ...baseOptions, underpaymentTolerance: 1.5 })
      ).toThrow(/fraction between 0 and 1/)
    })

    it("refuses a chainProviders list with fewer than two different services", () => {
      for (const list of [
        ["whatsonchain"],
        ["bitails", "bitails"],
        [{ name: "whatsonchain", apiKey: "k" }],
      ]) {
        expect(() =>
          BsvProviderService.validateOptions({ ...baseOptions, chainProviders: list as never })
        ).toThrow(/at least two in chainProviders/)
      }

      expect(() =>
        BsvProviderService.validateOptions({
          ...baseOptions,
          chainProviders: [{ name: "whatsonchain", apiKey: "k" }, "bananablocks"],
        })
      ).not.toThrow()
    })

    it("rejects unknown and empty service lists and bad limits", () => {
      expect(() =>
        BsvProviderService.validateOptions({
          ...baseOptions,
          chainProviders: ["nowhere" as never],
        })
      ).toThrow(/unknown service/)
      expect(() =>
        BsvProviderService.validateOptions({ ...baseOptions, priceProviders: [] })
      ).toThrow(/at least one entry/)
      expect(() =>
        BsvProviderService.validateOptions({
          ...baseOptions,
          chainProviders: [{ name: "bitails", limits: { perSecond: 0 } }],
        })
      ).toThrow(/positive number/)
      expect(() =>
        BsvProviderService.validateOptions({ ...baseOptions, watchDays: 0 })
      ).toThrow(/watchDays/)
    })
  })

  describe("electrum option", () => {
    const check = (electrum: unknown) =>
      BsvProviderService.validateOptions({ ...baseOptions, electrum: electrum as never })

    it("is on by default and can be turned off", () => {
      expect(electrumFor(baseOptions)).toEqual({
        servers: ["wss://sv2.satoshi.io:50004"],
        maxSubscriptions: 1000,
      })
      expect(electrumFor({ ...baseOptions, electrum: false })).toBe(false)
      expect(() => check(undefined)).not.toThrow()
      expect(() => check(false)).not.toThrow()
    })

    it("takes servers and a subscription cap", () => {
      expect(() => check({})).not.toThrow()
      expect(electrumFor({ ...baseOptions, electrum: { maxSubscriptions: 50 } })).toEqual({
        servers: ["wss://sv2.satoshi.io:50004"],
        maxSubscriptions: 50,
      })
      expect(
        electrumFor({ ...baseOptions, electrum: { servers: ["wss://a.test:1", "wss://b.test:2"] } })
      ).toEqual({ servers: ["wss://a.test:1", "wss://b.test:2"], maxSubscriptions: 1000 })
      expect(() => check({ servers: ["wss://a.test:1"], maxSubscriptions: 10 })).not.toThrow()
    })

    it("refuses plain ws except on this machine", () => {
      expect(() => check({ servers: ["ws://sv2.satoshi.io:50004"] })).toThrow(/wss:\/\/. ws:\/\/ is only accepted for localhost/)
      expect(() => check({ servers: ["tcp://sv2.satoshi.io:50001"] })).toThrow(/must start with wss/)
      expect(() => check({ servers: ["wss://ok.test:1", "ws://elsewhere.test:2"] })).toThrow(/wss/)
      expect(() => check({ servers: ["ws://127.0.0.1:9"] })).not.toThrow()
      expect(() => check({ servers: ["ws://localhost:9"] })).not.toThrow()
    })

    it("refuses shapes that cannot work", () => {
      expect(() => check(true)).toThrow(/must be false, or an object/)
      expect(() => check("wss://sv2.satoshi.io:50004")).toThrow(/must be false, or an object/)
      expect(() => check({ servers: [] })).toThrow(/at least one address/)
      expect(() => check({ servers: "wss://a.test" })).toThrow(/at least one address/)
      expect(() => check({ servers: [42] })).toThrow(/must be a text/)
      expect(() => check({ maxSubscriptions: 0 })).toThrow(/maxSubscriptions/)
      expect(() => check({ maxSubscriptions: 1.5 })).toThrow(/maxSubscriptions/)
    })

    it("does not accept electrumr in chainProviders, so the sweep order cannot hold it", () => {
      for (const list of [
        ["whatsonchain", "electrumr"],
        [{ name: "electrumr" }, "whatsonchain"],
      ]) {
        expect(() =>
          BsvProviderService.validateOptions({ ...baseOptions, chainProviders: list as never })
        ).toThrow(/electrum option/)
      }
    })
  })

  describe("initiatePayment", () => {
    it("quotes the order total on the next address and keys the session by it", async () => {
      const { provider, rates } = buildProvider()

      const result = await provider.initiatePayment({
        amount: 100,
        currency_code: "usd",
        data: { session_id: "payses_1" },
        context: { idempotency_key: "payses_1" },
      })

      expect(rates.getRate).toHaveBeenCalledWith("usd")
      expect(result.id).toEqual(addressAt(0))
      expect(result.status).toEqual(PaymentSessionStatus.PENDING)
      expect(result.data).toEqual(
        expect.objectContaining({
          address: addressAt(0),
          session_id: "payses_1",
          fiat_amount: 100,
          expected_fiat: 100,
          bsv_price: 100_000,
          // 100 USD at 100,000 USD/BSV is 0.001 BSV
          expected_satoshis: 100_000,
          amount_bsv: "0.00100000",
          payment_uri: `bitcoin:${addressAt(0)}?sv&amount=0.00100000`,
          paid_fiat: 0,
          payment_status: BsvPaymentStatus.NEW,
          required_confirmations: 2,
        })
      )
      expect((result.data as BsvPaymentData).payments).toHaveLength(1)
    })

    it("hands out the next index each time", async () => {
      const { provider } = buildProvider()
      const input = (id: string) => ({
        amount: 100,
        currency_code: "usd",
        data: { session_id: id },
        context: { idempotency_key: id },
      })

      const first = await provider.initiatePayment(input("payses_1"))
      const second = await provider.initiatePayment(input("payses_2"))

      expect(first.id).toEqual(addressAt(0))
      expect(second.id).toEqual(addressAt(1))
    })

    it("returns the same address when the same session asks twice", async () => {
      const { provider, store } = buildProvider()
      const input = {
        amount: 100,
        currency_code: "usd",
        data: { session_id: "payses_1" },
        context: { idempotency_key: "payses_1" },
      }

      const first = await provider.initiatePayment(input)
      const second = await provider.initiatePayment(input)

      expect(second.id).toEqual(first.id)
      expect(await store.peekNextIndex(account.id)).toBe(1)
    })

    const input = {
      amount: 100,
      currency_code: "usd",
      data: { session_id: "payses_1" },
      context: { idempotency_key: "payses_1" },
    }

    it("skips an address whose transaction history shows it was used", async () => {
      const used = new Set([addressAt(0)])
      const { provider, reader, container } = buildProvider({}, { reader: buildReader((a) => used.has(a)) })

      const result = await provider.initiatePayment(input)

      expect(result.id).toEqual(addressAt(1))
      expect(container.logger.warn).toHaveBeenCalledWith(
        "BSV address at index 0 already has transactions (whatsonchain). Skipping it."
      )
      expect(reader.addressHistory).toHaveBeenCalledTimes(1)
    })

    it("looks ahead: the next 20 addresses are read in one call", async () => {
      const used = new Set([0, 1, 2, 3, 4].map(addressAt))
      const { provider, reader } = buildProvider({}, { reader: buildReader((a) => used.has(a)) })

      const result = await provider.initiatePayment(input)

      expect(result.id).toEqual(addressAt(5))
      expect(reader.addressHistory).toHaveBeenCalledTimes(1)
      expect(reader.addressHistory.mock.calls[0][0]).toEqual(Array.from({ length: 20 }, (_, i) => addressAt(i)))
    })

    it("hands out an address no data service could answer for", async () => {
      const { provider, store } = buildProvider({}, { reader: buildReader(() => undefined) })

      const result = await provider.initiatePayment(input)

      expect(result.id).toEqual(addressAt(0))
      expect(await store.peekNextIndex(account.id)).toBe(1)
    })

    it("refuses when two data services list transactions for the next 20 addresses", async () => {
      const { provider, reader } = buildProvider({}, { reader: buildReader(() => true) })

      await expect(provider.initiatePayment(input)).rejects.toThrow(
        "The next 20 addresses of this account already have transactions. Paste the extended public key of an account that only this store uses."
      )
      // One look-ahead call, then a second opinion from the other services.
      expect(reader.addressHistory).toHaveBeenCalledTimes(2)
      expect(reader.addressHistory.mock.calls[1][1]).toEqual({ notFrom: ["whatsonchain"] })
    })

    it("one service listing transactions for every address cannot refuse payments", async () => {
      // The first service lists history for everything; the others list none.
      const { provider, container } = buildProvider(
        {},
        { reader: buildReader((_a, notFrom) => !notFrom.length) }
      )

      const result = await provider.initiatePayment(input)

      expect(result.id).toEqual(addressAt(0))
      expect(container.logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/no other data service confirmed it for the address at index 0/)
      )
    })

    it("hands out the first skipped address when no other service can give a second opinion", async () => {
      const { provider } = buildProvider(
        {},
        { reader: buildReader((_a, notFrom) => (notFrom.length ? undefined : true)) }
      )

      expect((await provider.initiatePayment(input)).id).toEqual(addressAt(0))
    })

    it("a service whose used flag says true for every address does not block payments", async () => {
      // A real reader: WhatsOnChain's used flag says true for every address,
      // and its history lists nothing.
      const { fetch, calls } = mockFetch({
        [`${WOC}/address/`]: () => ({ body: true }),
        [`${WOC}/addresses/history/all`]: (_url, init) => ({
          body: (JSON.parse(String(init.body)).addresses as string[]).map((address) => ({
            address,
            confirmed: { result: [], error: "" },
            unconfirmed: { result: [], error: "" },
          })),
        }),
      })
      const { reader } = buildChainReader({ providers: [{ name: "whatsonchain", baseUrl: WOC }], fetch })
      const { provider } = buildProvider({}, { reader })

      expect((await provider.initiatePayment(input)).id).toEqual(addressAt(0))
      expect(calls.map((call) => call.url)).toEqual([`${WOC}/addresses/history/all`])
    })

    /** A Bitails history answer per address, from its URL. */
    const bitailsBy =
      (answer: (index: number) => "used" | "fail") =>
      (url: string) => {
        const address = url.slice(`${BITAILS}/address/`.length).split("/")[0]
        const index = Array.from({ length: 40 }, (_, i) => addressAt(i)).indexOf(address)

        return answer(index) === "fail"
          ? { status: 500 }
          : { body: [{ address, histories: [{ txid: "aa".repeat(32) }] }] }
      }

    it("an address Bitails listed as used is not handed out when its next call fails", async () => {
      // WhatsOnChain cannot answer; Bitails lists a transaction for index 0, then fails.
      const { fetch } = mockFetch({
        [`${WOC}/addresses/history/all`]: () => ({ status: 500 }),
        [`${BITAILS}/address/`]: bitailsBy((index) => (index === 0 ? "used" : "fail")),
      })
      const { reader } = buildChainReader({
        providers: [
          { name: "whatsonchain", baseUrl: WOC },
          { name: "bitails", baseUrl: BITAILS },
        ],
        fetch,
      })
      const { provider } = buildProvider({}, { reader })

      expect((await provider.initiatePayment(input)).id).toEqual(addressAt(1))
    })

    it("a second opinion Bitails stops giving hands out the first address it did not confirm", async () => {
      // WhatsOnChain lists every address; Bitails confirms 0 to 14, then fails.
      const { fetch } = mockFetch({
        [`${WOC}/addresses/history/all`]: (_url, init) => ({
          body: (JSON.parse(String(init.body)).addresses as string[]).map((address) => ({
            address,
            confirmed: { result: [{ tx_hash: "bb".repeat(32), height: 900_000 }], error: "" },
            unconfirmed: { result: [], error: "" },
          })),
        }),
        [`${BITAILS}/address/`]: bitailsBy((index) => (index < 15 ? "used" : "fail")),
      })
      const { reader } = buildChainReader({
        providers: [
          { name: "whatsonchain", baseUrl: WOC },
          { name: "bitails", baseUrl: BITAILS },
        ],
        fetch,
      })
      const { provider, container } = buildProvider({}, { reader })

      expect((await provider.initiatePayment(input)).id).toEqual(addressAt(15))
      expect(container.logger.warn).toHaveBeenCalledWith(
        expect.stringMatching(/no other data service confirmed it for the address at index 15/)
      )
    })

    it("on Bitails alone, n skipped addresses cost n+1 calls", async () => {
      const { fetch, calls } = mockFetch({
        [`${BITAILS}/address/`]: (url) => {
          const address = url.slice(`${BITAILS}/address/`.length).split("/")[0]
          const used = [0, 1, 2].map(addressAt).includes(address)

          return { body: [{ address, histories: used ? [{ txid: "aa".repeat(32) }] : [] }] }
        },
      })
      const { reader } = buildChainReader({ providers: [{ name: "bitails", baseUrl: BITAILS }], fetch })
      const { provider } = buildProvider({}, { reader })

      expect((await provider.initiatePayment(input)).id).toEqual(addressAt(3))
      expect(calls).toHaveLength(4)
    })

    it("a refusal costs one look-ahead call and a second opinion of up to 20 Bitails calls", async () => {
      const { fetch, calls } = mockFetch({
        [`${WOC}/addresses/history/all`]: (_url, init) => ({
          body: (JSON.parse(String(init.body)).addresses as string[]).map((address) => ({
            address,
            confirmed: { result: [{ tx_hash: "bb".repeat(32), height: 900_000 }], error: "" },
            unconfirmed: { result: [], error: "" },
          })),
        }),
        [`${BITAILS}/address/`]: bitailsBy(() => "used"),
      })
      const { reader } = buildChainReader({
        providers: [
          { name: "whatsonchain", baseUrl: WOC },
          { name: "bitails", baseUrl: BITAILS },
        ],
        fetch,
      })
      const { provider } = buildProvider({}, { reader })

      await expect(provider.initiatePayment(input)).rejects.toThrow(/next 20 addresses of this account/)
      expect(calls.filter((call) => call.url.startsWith(WOC))).toHaveLength(1)
      expect(calls.filter((call) => call.url.startsWith(BITAILS))).toHaveLength(20)
    })

    describe("gap warning", () => {
      const checkout = (provider: BsvProviderService, n: number) =>
        provider.initiatePayment({
          amount: 100,
          currency_code: "usd",
          data: { session_id: `payses_${n}` },
          context: { idempotency_key: `payses_${n}` },
        })
      const gapWarnings = (container: { logger: { warn: jest.Mock } }) =>
        container.logger.warn.mock.calls.map((call) => String(call[0])).filter((text) => /gap limit/.test(text))
      const pay = (store: MemoryStore, index: number) =>
        store.claimOutput({
          id: `paid${index}:0`, txid: `paid${index}`, vout: 0, address: addressAt(index), satoshis: 1,
          block_height: 1, first_seen_at: Date.now(), reported_by: "x", kind: "counted",
        })

      it("warns once, for the first address handed out after 20 unused ones, and again after a payment", async () => {
        const { provider, store, container } = buildProvider({}, { reader: buildReader(() => false) })

        for (let n = 0; n < 20; n += 1) {
          await checkout(provider, n)
        }
        expect(gapWarnings(container)).toEqual([])

        expect((await checkout(provider, 20)).id).toEqual(addressAt(20))
        expect(gapWarnings(container)).toEqual([
          "BSV address number 20 was handed out, and the 20 addresses before it (numbers 0 to 19) have no payment we know of. Wallets stop scanning after 20 unused addresses, so raise your wallet's gap limit or rescan the account to see payments to address 20 and later ones.",
        ])

        // Later addresses of the same run, also after a restart, add nothing.
        await checkout(provider, 21)
        const restarted = buildProvider({}, { store, reader: buildReader(() => false) })

        await checkout(restarted.provider, 22)
        expect(gapWarnings(container)).toHaveLength(1)
        expect(gapWarnings(restarted.container)).toEqual([])

        // Address 22 is paid; the next run is counted from 23.
        await pay(store, 22)
        for (let n = 23; n < 43; n += 1) {
          await checkout(restarted.provider, n)
        }
        expect(gapWarnings(restarted.container)).toEqual([])

        await checkout(restarted.provider, 43)
        expect(gapWarnings(restarted.container)).toEqual([
          expect.stringMatching(/^BSV address number 43 was handed out, and the 20 addresses before it \(numbers 23 to 42\)/),
        ])
      })

      it("a payment that comes after the warning does not take it back", async () => {
        const { provider, store, container } = buildProvider({}, { reader: buildReader(() => false) })

        for (let n = 0; n < 20; n += 1) {
          await checkout(provider, n)
        }
        // The first address beyond the reach of a wallet that stops after 20 is paid at once.
        await checkout(provider, 20)
        await pay(store, 20)

        expect(gapWarnings(container)).toHaveLength(1)
      })

      it("records skipped addresses as used, so a wallet used before gets no warning", async () => {
        // The wallet already used 0 to 14.
        const used = new Set(Array.from({ length: 15 }, (_, i) => addressAt(i)))
        const { provider, store, container } = buildProvider({}, { reader: buildReader((a) => used.has(a)) })

        expect((await checkout(provider, 0)).id).toEqual(addressAt(15))
        expect([...store.skipped.values()].map((item) => [item.derivation_index, item.reported_by])).toEqual(
          Array.from({ length: 15 }, (_, i) => [i, "whatsonchain"])
        )

        for (let n = 1; n < 20; n += 1) {
          await checkout(provider, n)
        }
        expect(gapWarnings(container)).toEqual([])

        await checkout(provider, 20)
        expect(gapWarnings(container)).toEqual([
          expect.stringMatching(/^BSV address number 35 was handed out, and the 20 addresses before it \(numbers 15 to 34\)/),
        ])
      })

      it("a skip no other service confirmed counts as unused", async () => {
        // The first service lists history for every address; the others list none.
        const { provider, store, container } = buildProvider(
          {},
          { reader: buildReader((_a, notFrom) => !notFrom.length) }
        )

        expect((await checkout(provider, 0)).id).toEqual(addressAt(0))
        expect(store.skipped.size).toBe(0)
        expect(gapWarnings(container)).toEqual([])

        // The next checkout skips 20 to 39 the same way and hands out 20: a wallet
        // that stops after 20 unused addresses never reaches it.
        expect((await checkout(provider, 1)).id).toEqual(addressAt(20))
        expect(gapWarnings(container)).toEqual([
          expect.stringMatching(/^BSV address number 20 was handed out, and the 20 addresses before it \(numbers 0 to 19\)/),
        ])
      })

      it("records the skips another service confirmed when it still hands out an address", async () => {
        // The first service lists history for every address; another confirms 0 to 14.
        const confirmed = new Set(Array.from({ length: 15 }, (_, i) => addressAt(i)))
        const { provider, store } = buildProvider(
          {},
          { reader: buildReader((a, notFrom) => (notFrom.length ? confirmed.has(a) : true)) }
        )

        expect((await checkout(provider, 0)).id).toEqual(addressAt(15))
        expect([...store.skipped.values()].map((item) => item.derivation_index)).toEqual(
          Array.from({ length: 15 }, (_, i) => i)
        )
      })

      it("a payment inside a run already warned about starts a new run with its own warning", async () => {
        const { provider, store, container } = buildProvider({}, { reader: buildReader(() => false) })

        for (let n = 0; n < 26; n += 1) {
          await checkout(provider, n)
        }
        expect(gapWarnings(container)).toHaveLength(1)

        // A late payment to address 21: the unused run now starts at 22.
        await pay(store, 21)
        for (let n = 26; n < 42; n += 1) {
          await checkout(provider, n)
        }
        expect(gapWarnings(container)).toHaveLength(1)

        await checkout(provider, 42)
        expect(gapWarnings(container)[1]).toMatch(
          /^BSV address number 42 was handed out, and the 20 addresses before it \(numbers 22 to 41\)/
        )
      })

      it("a gap check that fails is made again by the next address of the run", async () => {
        const { provider, store, container } = buildProvider({}, { reader: buildReader(() => false) })

        for (let n = 0; n < 20; n += 1) {
          await checkout(provider, n)
        }
        jest.spyOn(store, "lastUsedBelow").mockRejectedValueOnce(new Error("connection lost"))
        await checkout(provider, 20)
        expect(gapWarnings(container)).toEqual([])

        await checkout(provider, 21)
        expect(gapWarnings(container)).toEqual([
          expect.stringMatching(/^BSV address number 21 was handed out, and the 21 addresses before it \(numbers 0 to 20\)/),
        ])
      })

      it("keeps the skips another service confirmed, and those of a refusal", async () => {
        const { provider, store } = buildProvider({}, { reader: buildReader(() => true) })

        await expect(checkout(provider, 0)).rejects.toThrow(/next 20 addresses of this account/)
        expect([...store.skipped.values()].map((item) => item.derivation_index)).toEqual(
          Array.from({ length: 20 }, (_, i) => i)
        )
      })

      it("an index that was never handed out counts as unused", async () => {
        const { provider, store, container } = buildProvider({}, { reader: buildReader(() => false) })
        const insert = store.insertAddress.bind(store)

        // The first issuance fails after it took index 0.
        jest.spyOn(store, "insertAddress").mockRejectedValueOnce(new Error("connection lost")).mockImplementation(insert)
        await expect(checkout(provider, 0)).rejects.toThrow("connection lost")

        for (let n = 1; n < 20; n += 1) {
          await checkout(provider, n)
        }
        expect(gapWarnings(container)).toEqual([])

        expect((await checkout(provider, 20)).id).toEqual(addressAt(20))
        expect(gapWarnings(container)).toEqual([
          expect.stringMatching(/\(numbers 0 to 19\)/),
        ])
      })

      it("a gap check that fails does not fail the checkout", async () => {
        const { provider, store, container } = buildProvider({}, { reader: buildReader(() => false) })

        jest.spyOn(store, "lastUsedBelow").mockRejectedValue(new Error("connection lost"))

        expect((await checkout(provider, 0)).id).toEqual(addressAt(0))
        expect(container.logger.error).toHaveBeenCalledWith(
          "The gap check for BSV address number 0 failed: connection lost"
        )
      })

      it("a skip record that cannot be written does not fail the checkout", async () => {
        const used = new Set([addressAt(0)])
        const { provider, store, container } = buildProvider({}, { reader: buildReader((a) => used.has(a)) })

        jest.spyOn(store, "recordSkipped").mockRejectedValue(new Error("connection lost"))

        expect((await checkout(provider, 0)).id).toEqual(addressAt(1))
        expect(container.logger.error).toHaveBeenCalledWith(
          "Could not record 1 skipped BSV addresses for the gap check: connection lost"
        )
      })
    })

    it("skips addresses this store already handed out without asking, and without counting them", async () => {
      const store = new MemoryStore()

      // A counter set back (a restored database) under 30 addresses already handed out.
      for (let index = 0; index < 30; index += 1) {
        await store.insertAddress(
          row({ id: addressAt(index), derivation_index: index, idempotency_key: `payses_old${index}` })
        )
      }

      const { provider, reader } = buildProvider({}, { store, reader: buildReader(() => false) })

      const result = await provider.initiatePayment(input)

      const asked = reader.addressHistory.mock.calls.flatMap(([addresses]: [string[]]) => addresses)

      expect(result.id).toEqual(addressAt(30))
      expect(asked).not.toContain(addressAt(0))
      expect(asked).not.toContain(addressAt(29))
    })

    it("refuses a currency no price source quotes before an index is spent", async () => {
      const rates = buildRates()

      rates.quotes.mockReturnValue(false)

      const { provider, store } = buildProvider({}, { rates })

      await expect(
        provider.initiatePayment({
          amount: 100,
          currency_code: "kes",
          data: { session_id: "payses_1" },
          context: { idempotency_key: "payses_1" },
        })
      ).rejects.toThrow(/cannot be priced in KES/)
      expect(await store.peekNextIndex(account.id)).toBe(0)
    })

    it("refuses a zero total and a missing session id", async () => {
      const { provider, store } = buildProvider()

      await expect(
        provider.initiatePayment({
          amount: 0,
          currency_code: "usd",
          data: { session_id: "payses_1" },
        })
      ).rejects.toThrow(/above zero/)
      await expect(
        provider.initiatePayment({ amount: 100, currency_code: "usd", data: {} })
      ).rejects.toThrow(/payment session id/)
      expect(await store.peekNextIndex(account.id)).toBe(0)
    })

    it("does not spend an index when no price is available", async () => {
      const rates = buildRates()

      rates.getRate.mockRejectedValue(
        new PriceUnavailableError("BSV prices are not available right now. Please try again shortly.")
      )

      const { provider, store } = buildProvider({}, { rates })

      await expect(
        provider.initiatePayment({
          amount: 100,
          currency_code: "usd",
          data: { session_id: "payses_1" },
          context: { idempotency_key: "payses_1" },
        })
      ).rejects.toThrow(/prices are not available/)
      expect(await store.peekNextIndex(account.id)).toBe(0)
    })

    it("never puts the xpub or the derivation index in the session data", async () => {
      const { provider } = buildProvider()
      const result = await provider.initiatePayment({
        amount: 100,
        currency_code: "usd",
        data: { session_id: "payses_1" },
        context: { idempotency_key: "payses_1" },
      })
      const text = JSON.stringify(result)

      expect(text).not.toContain(XPUB)
      expect(text).not.toContain(account.id)
      expect(text).not.toMatch(/derivation|xpub/)
    })
  })

  describe("getPaymentStatus", () => {
    it("stays pending while nothing has arrived", async () => {
      const { provider, store } = buildProvider()

      await seed(store, row())

      const result = await provider.getPaymentStatus(sessionInput())

      expect(result.status).toEqual(PaymentSessionStatus.PENDING)
    })

    it("waits while a payment is below the required confirmations", async () => {
      const { provider, store } = buildProvider()

      await seed(store, row({ status: "in_progress", confirmations: 1, txid: "tx" }))
      await countOutput(store, addressAt(0), 100_000)

      const result = await provider.getPaymentStatus(sessionInput())

      expect(result.status).toEqual(PaymentSessionStatus.PENDING_AUTHORIZATION)
    })

    it("does not ask for the order while what was counted is far below the quote", async () => {
      const { provider, store } = buildProvider()

      await seed(store, row({ status: "in_progress", confirmations: 0, txid: "tx" }))
      await countOutput(store, addressAt(0), 1)

      const result = await provider.getPaymentStatus(sessionInput())

      expect(result.status).toEqual(PaymentSessionStatus.PENDING)
    })

    it("is captured once the active address settled in full", async () => {
      const { provider, store } = buildProvider()

      await seed(store, settledRow())

      const result = await provider.getPaymentStatus(sessionInput())

      expect(result.status).toEqual(PaymentSessionStatus.CAPTURED)
      expect(result.data).toEqual(expect.objectContaining({ paid_fiat: 100, underpaid: false }))
    })

    it("waits for the remainder of a settled underpayment", async () => {
      const { provider, store } = buildProvider()

      await seed(store, settledRow({ paid_satoshis: 40_000, paid_fiat: 40 }))

      const result = await provider.getPaymentStatus(sessionInput())

      expect(result.status).toEqual(PaymentSessionStatus.PENDING_AUTHORIZATION)
      expect(result.data).toEqual(expect.objectContaining({ paid_fiat: 40, underpaid: true }))
    })

    it("accepts a shortfall within the merchant's tolerance", async () => {
      const { provider, store } = buildProvider({ underpaymentTolerance: 0.02 })

      await seed(store, settledRow({ paid_satoshis: 98_500, paid_fiat: 98.5 }))

      const result = await provider.getPaymentStatus(sessionInput())

      expect(result.status).toEqual(PaymentSessionStatus.CAPTURED)
    })

    it("flags a payment that exceeds the overpayment tolerance", async () => {
      const { provider, store } = buildProvider()

      await seed(store, settledRow({ paid_satoshis: 120_000, paid_fiat: 120 }))

      const result = await provider.getPaymentStatus(sessionInput())

      expect(result.status).toEqual(PaymentSessionStatus.CAPTURED)
      expect(result.data).toEqual(expect.objectContaining({ overpaid: true }))
    })

    it("is paid once the follow-up address for the remainder settles", async () => {
      const { provider, store } = buildProvider()

      await seed(
        store,
        settledRow({ paid_satoshis: 40_000, paid_fiat: 40 }),
        settledRow({
          id: NEXT(),
          derivation_index: 1,
          sequence_no: 1,
          fiat_amount: 60,
          expected_satoshis: 50_000,
          bsv_price: 120_000,
          paid_satoshis: 50_000,
          paid_fiat: 60,
          txid: "tx2",
        })
      )

      const result = await provider.getPaymentStatus(sessionInput())

      expect(result.status).toEqual(PaymentSessionStatus.CAPTURED)
      expect(result.data).toEqual(
        expect.objectContaining({
          paid_fiat: 100,
          fiat_amount: 100,
          address: NEXT(),
          underpaid: false,
        })
      )
    })

    it("flags only the overpayment when the remainder was overpaid", async () => {
      const { provider, store } = buildProvider()

      await seed(
        store,
        settledRow({ paid_satoshis: 40_000, paid_fiat: 40 }),
        settledRow({
          id: NEXT(),
          derivation_index: 1,
          sequence_no: 1,
          fiat_amount: 60,
          expected_satoshis: 50_000,
          bsv_price: 120_000,
          paid_satoshis: 60_000,
          paid_fiat: 72,
          txid: "tx2",
        })
      )

      const result = await provider.getPaymentStatus(sessionInput())

      expect(result.status).toEqual(PaymentSessionStatus.CAPTURED)
      expect(result.data).toEqual(expect.objectContaining({ underpaid: false, overpaid: true }))
    })

    it("ignores amounts and addresses in the data that disagree with the tables", async () => {
      const { provider, store } = buildProvider()

      await seed(store, row())

      const result = await provider.getPaymentStatus(
        sessionInput({
          client: { paid: true },
          expected_satoshis: 1,
          paid_fiat: 100,
          payment_status: 2,
        })
      )

      expect(result.status).toEqual(PaymentSessionStatus.PENDING)
      expect(result.data).toEqual(
        expect.objectContaining({ expected_satoshis: 100_000, paid_fiat: 0, payment_status: 0 })
      )
    })

    it("lists an address of another session as rejected and does not count it", async () => {
      const { provider, store, container } = buildProvider()

      await seed(
        store,
        row(),
        settledRow({
          id: NEXT(),
          derivation_index: 1,
          idempotency_key: "payses_other",
        })
      )
      await store.claimOutput({
        id: "txA:0",
        txid: "txA",
        vout: 0,
        address: NEXT(),
        satoshis: 100_000,
        block_height: 100,
        first_seen_at: Date.now(),
        reported_by: "whatsonchain",
        kind: "counted",
      })

      const result = await provider.getPaymentStatus(sessionInput({ address: NEXT() }))

      expect(result.status).toEqual(PaymentSessionStatus.PENDING)
      expect((result.data as BsvPaymentData).rejected_outputs).toEqual([
        expect.objectContaining({ txid: "txA", vout: 0, satoshis: 100_000 }),
      ])
      expect(container.logger.error).toHaveBeenCalledWith(
        expect.stringContaining("another session")
      )
    })

    it("shows late and before-issue outputs for manual reconciliation", async () => {
      const { provider, store } = buildProvider()

      await seed(store, settledRow())
      await store.claimOutput({
        id: "txL:1",
        txid: "txL",
        vout: 1,
        address: addressAt(0),
        satoshis: 5_000,
        block_height: null,
        first_seen_at: Date.now(),
        reported_by: "bananablocks",
        kind: "late",
      })

      const result = await provider.getPaymentStatus(sessionInput())

      expect((result.data as BsvPaymentData).late_outputs).toEqual([
        expect.objectContaining({ txid: "txL", satoshis: 5_000, confirmations: 0 }),
      ])
    })
  })

  describe("updatePayment", () => {
    it("re-quotes an expired price lock when nothing has been received", async () => {
      const { provider, store } = buildProvider({}, { rates: buildRates(125_000) })

      await seed(store, row({ price_locked_until: Date.now() - 1 }))

      const result = await provider.updatePayment({
        amount: 100,
        currency_code: "usd",
        ...sessionInput(),
      })

      expect(result.status).toEqual(PaymentSessionStatus.PENDING)
      expect(result.data).toEqual(
        expect.objectContaining({
          address: addressAt(0),
          bsv_price: 125_000,
          expected_satoshis: 80_000,
        })
      )
      expect((result.data as BsvPaymentData).price_locked_until).toBeGreaterThan(Date.now())
      expect(await store.peekNextIndex(account.id)).toBe(0)
    })

    it("keeps a valid quote as it is", async () => {
      const rates = buildRates(125_000)
      const { provider, store } = buildProvider({}, { rates })
      const seeded = row()

      await seed(store, seeded)

      const result = await provider.updatePayment({
        amount: 100,
        currency_code: "usd",
        ...sessionInput(),
      })

      expect(rates.getRate).not.toHaveBeenCalled()
      expect(result.data).toEqual(
        expect.objectContaining({
          expected_satoshis: 100_000,
          price_locked_until: seeded.price_locked_until,
        })
      )
    })

    it("re-quotes a changed total on the same address", async () => {
      const { provider, store } = buildProvider()

      await seed(store, row())

      const result = await provider.updatePayment({
        amount: 150,
        currency_code: "usd",
        ...sessionInput(),
      })

      expect(result.data).toEqual(
        expect.objectContaining({
          address: addressAt(0),
          fiat_amount: 150,
          expected_fiat: 150,
          expected_satoshis: 150_000,
        })
      )
    })

    it("leaves a payment in progress alone, even once the lock expired", async () => {
      const rates = buildRates(125_000)
      const { provider, store } = buildProvider({}, { rates })

      await seed(
        store,
        row({ status: "in_progress", txid: "tx", price_locked_until: Date.now() - 1 })
      )
      await countOutput(store, addressAt(0), 100_000)

      const result = await provider.updatePayment({
        amount: 100,
        currency_code: "usd",
        ...sessionInput(),
      })

      expect(rates.getRate).not.toHaveBeenCalled()
      expect(result.status).toEqual(PaymentSessionStatus.PENDING_AUTHORIZATION)
      expect(result.data).toEqual(expect.objectContaining({ expected_satoshis: 100_000 }))
    })

    it("quotes the remainder of a settled underpayment on a new address at the current rate", async () => {
      const { provider, store } = buildProvider({}, { rates: buildRates(120_000) })

      await seed(store, settledRow({ paid_satoshis: 40_000, paid_fiat: 40 }))

      const result = await provider.updatePayment({
        amount: 100,
        currency_code: "usd",
        ...sessionInput(),
      })

      expect(result.status).toEqual(PaymentSessionStatus.PENDING_AUTHORIZATION)
      expect(result.data).toEqual(
        expect.objectContaining({
          paid_fiat: 40,
          expected_fiat: 60,
          bsv_price: 120_000,
          expected_satoshis: 50_000,
          payment_status: BsvPaymentStatus.NEW,
          underpaid: true,
        })
      )
      expect(result.data.address).not.toEqual(addressAt(0))

      const { payments } = result.data as BsvPaymentData

      expect(payments).toHaveLength(2)
      expect(payments[0]).toEqual(expect.objectContaining({ address: addressAt(0), paid_fiat: 40 }))
    })

    it("does not hand out another address while the remainder is unpaid", async () => {
      const { provider, store } = buildProvider()

      await seed(
        store,
        settledRow({ paid_satoshis: 40_000, paid_fiat: 40 }),
        row({
          id: NEXT(),
          derivation_index: 1,
          sequence_no: 1,
          fiat_amount: 60,
          expected_satoshis: 60_000,
        })
      )

      const result = await provider.updatePayment({
        amount: 100,
        currency_code: "usd",
        ...sessionInput(),
      })

      expect((result.data as BsvPaymentData).payments).toHaveLength(2)
      expect(await store.peekNextIndex(account.id)).toBe(0)
    })

    it("does not touch a paid session", async () => {
      const rates = buildRates()
      const { provider, store } = buildProvider({}, { rates })

      await seed(store, settledRow())

      const result = await provider.updatePayment({
        amount: 100,
        currency_code: "usd",
        ...sessionInput(),
      })

      expect(rates.getRate).not.toHaveBeenCalled()
      expect(result.status).toEqual(PaymentSessionStatus.CAPTURED)
    })

    it("ignores amounts a shopper could write into the session data", async () => {
      const { provider, store } = buildProvider()

      await seed(store, row())

      const result = await provider.updatePayment({
        amount: 100,
        currency_code: "usd",
        ...sessionInput({ expected_satoshis: 1, price_locked_until: 0, fiat_amount: 1 }),
      })

      expect(result.data).toEqual(
        expect.objectContaining({ expected_satoshis: 100_000, fiat_amount: 100 })
      )
    })
  })

  describe("authorizePayment", () => {
    it("asks for the active address to be read at the next run", async () => {
      const { provider, store } = buildProvider()

      await seed(store, row({ next_check_at: Date.now() + 600_000 }))

      const result = await provider.authorizePayment(sessionInput())
      const [active] = await store.listByKey("payses_1")

      expect(result.status).toEqual(PaymentSessionStatus.PENDING)
      expect(active.next_check_at).toBeLessThanOrEqual(Date.now())
    })
  })

  describe("refundPayment", () => {
    it("refuses to refund on-chain", async () => {
      const { provider } = buildProvider()

      await expect(
        provider.refundPayment({ amount: 100, data: { session_id: "payses_1" } })
      ).rejects.toThrow(/cannot be refunded/)
    })
  })

  describe("capturePayment", () => {
    it("refuses to capture an underpaid session", async () => {
      const { provider, store } = buildProvider()

      await seed(store, settledRow({ paid_satoshis: 40_000, paid_fiat: 40 }))

      await expect(provider.capturePayment(sessionInput())).rejects.toThrow(/Cannot capture/)
    })

    it("records the capture of a paid session", async () => {
      const { provider, store } = buildProvider()

      await seed(store, settledRow())

      const result = await provider.capturePayment(sessionInput())

      expect((result.data as BsvPaymentData).captured_at).toEqual(expect.any(Number))
      expect((await store.listByKey("payses_1"))[0].captured_at).not.toBeNull()
    })
  })

  describe("cancelPayment", () => {
    it("marks the rows canceled and keeps watching them", async () => {
      const { provider, store } = buildProvider()

      await seed(store, row())

      const result = await provider.cancelPayment(sessionInput())
      const [canceled] = await store.listByKey("payses_1")

      expect((result.data as BsvPaymentData).canceled_at).toEqual(expect.any(Number))
      expect(canceled.status).toBe("canceled")
      expect(canceled.next_check_at).toBeGreaterThan(Date.now())
      expect(canceled.watch_until).toBeGreaterThan(Date.now())

      const status = await provider.getPaymentStatus(sessionInput())

      expect(status.status).toEqual(PaymentSessionStatus.CANCELED)
    })

    it("does nothing for a session without addresses", async () => {
      const { provider } = buildProvider()

      const result = await provider.deletePayment({ data: { session_id: "nope" } })

      expect(result.data).toEqual({ session_id: "nope" })
    })
  })

  describe("getWebhookActionAndData", () => {
    const event = (address: string = addressAt(0)) => ({
      data: { address },
      rawData: "",
      headers: {},
    })

    const openSession = (
      container: any,
      store: MemoryStore,
      id = "payses_1",
      address = addressAt(0)
    ) => {
      container.paymentSessionService.list.mockResolvedValue([
        { id, data: { address, session_id: "payses_1" } },
      ])
      void store
    }

    const persisted = (container: any): BsvPaymentData =>
      container.paymentSessionService.update.mock.calls.at(-1)[0].data

    it("ignores an address that is not a BSV address", async () => {
      const { provider } = buildProvider()

      const result = await provider.getWebhookActionAndData(event("not-an-address"))

      expect(result.action).toEqual(PaymentActions.NOT_SUPPORTED)
    })

    it("ignores an address of another account or no account", async () => {
      const { provider, store, container } = buildProvider()
      const foreign = "16ZqP5Tb22KJuvSAbjNkoiZs13mmRmexZA"

      await seed(store, row({ id: foreign, xpub_id: "someone-else" }))

      expect((await provider.getWebhookActionAndData(event(foreign))).action).toEqual(
        PaymentActions.NOT_SUPPORTED
      )
      expect(
        (await provider.getWebhookActionAndData(event("17fm4xevwDh3XRHv9UoqYrVgPMbwcGHsUs"))).action
      ).toEqual(PaymentActions.NOT_SUPPORTED)
      expect(container.paymentSessionService.list).not.toHaveBeenCalled()
    })

    it("marks the session paid-in-progress while the payment confirms", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, row({ status: "in_progress", txid: "tx", observed_seq: 1 }))
      await countOutput(store, addressAt(0), 100_000)
      openSession(container, store)

      const result = await provider.getWebhookActionAndData(event())

      expect(result.action).toEqual(PaymentActions.PENDING_AUTHORIZATION)
      expect(persisted(container)).toEqual(
        expect.objectContaining({
          payment_status: BsvPaymentStatus.IN_PROGRESS,
          txid: "tx",
          paid_fiat: 0,
        })
      )
      // The link between the address and the session is remembered.
      expect((await store.getAddress(addressAt(0)))!.session_id).toBe("payses_1")
    })

    it("completes the payment once the address settled", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, settledRow({ observed_seq: 2 }))
      openSession(container, store)

      const result = await provider.getWebhookActionAndData(event())

      expect(result).toEqual({
        action: PaymentActions.SUCCESSFUL,
        data: { session_id: "payses_1", amount: 100 },
      })
      expect(persisted(container)).toEqual(
        expect.objectContaining({
          payment_status: BsvPaymentStatus.SETTLED,
          paid_satoshis: 100_000,
          paid_fiat: 100,
        })
      )
    })

    it("answers pending while nothing is counted", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, row({ observed_seq: 1 }))
      openSession(container, store)

      const result = await provider.getWebhookActionAndData(event())

      expect(result.action).toEqual(PaymentActions.PENDING)
    })

    it("values a settled underpayment at the rate it was quoted at", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, settledRow({ paid_satoshis: 40_000, paid_fiat: 40, observed_seq: 2 }))
      openSession(container, store)

      const result = await provider.getWebhookActionAndData(event())

      expect(result.action).toEqual(PaymentActions.PENDING_AUTHORIZATION)
      expect(persisted(container)).toEqual(
        expect.objectContaining({ paid_satoshis: 40_000, paid_fiat: 40, underpaid: true })
      )
    })

    it("records and warns about an overpayment, and still completes the payment", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, settledRow({ paid_satoshis: 600_000, paid_fiat: 600, observed_seq: 2 }))
      openSession(container, store)

      const result = await provider.getWebhookActionAndData(event())

      expect(result.action).toEqual(PaymentActions.SUCCESSFUL)
      expect(persisted(container)).toEqual(
        expect.objectContaining({ paid_satoshis: 600_000, paid_fiat: 600, overpaid: true })
      )
      expect(container.logger.warn).toHaveBeenCalledWith(
        expect.stringContaining("overpaid: received 600")
      )
    })

    it("completes the payment once the follow-up address settles", async () => {
      const { provider, store, container } = buildProvider()

      await seed(
        store,
        settledRow({ paid_satoshis: 40_000, paid_fiat: 40, session_id: "payses_1" }),
        settledRow({
          id: NEXT(),
          derivation_index: 1,
          sequence_no: 1,
          fiat_amount: 60,
          expected_satoshis: 50_000,
          bsv_price: 120_000,
          paid_satoshis: 50_000,
          paid_fiat: 60,
          txid: "tx2",
          observed_seq: 1,
        })
      )
      openSession(container, store, "payses_1", NEXT())

      const result = await provider.getWebhookActionAndData(event(NEXT()))

      expect(result.action).toEqual(PaymentActions.SUCCESSFUL)
      expect(persisted(container)).toEqual(
        expect.objectContaining({ paid_fiat: 100, underpaid: false })
      )
    })

    it("refuses an address claimed by two open sessions", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, row({ observed_seq: 1, status: "in_progress" }))
      container.paymentSessionService.list.mockResolvedValue([
        { id: "payses_1", data: { address: addressAt(0) } },
        { id: "payses_2", data: { address: addressAt(0) } },
      ])

      const result = await provider.getWebhookActionAndData(event())

      expect(result.action).toEqual(PaymentActions.NOT_SUPPORTED)
      expect(container.logger.error).toHaveBeenCalledWith(expect.stringContaining("2 open"))
      expect(container.paymentSessionService.update).not.toHaveBeenCalled()
      expect((await store.getAddress(addressAt(0)))!.session_id).toBeNull()
    })

    it("refuses a session that is not the one the address was handed out for", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, row({ observed_seq: 1, status: "in_progress" }))
      container.paymentSessionService.list.mockResolvedValue([
        { id: "payses_9", data: { address: addressAt(0) } },
      ])

      const result = await provider.getWebhookActionAndData(event())

      expect(result.action).toEqual(PaymentActions.NOT_SUPPORTED)
      expect(container.paymentSessionService.update).not.toHaveBeenCalled()
    })

    it("refuses an address that no open session carries", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, row({ observed_seq: 1 }))
      container.paymentSessionService.list.mockResolvedValue([])

      const result = await provider.getWebhookActionAndData(event())

      expect(result.action).toEqual(PaymentActions.NOT_SUPPORTED)
    })
  })

  it("keeps two accounts apart", async () => {
    const first = buildProvider()
    const second = buildProvider({ xpub: OTHER_XPUB }, { store: first.store })
    const input = {
      amount: 100,
      currency_code: "usd",
      data: { session_id: "payses_1" },
      context: { idempotency_key: "payses_1" },
    }

    const result = await first.provider.initiatePayment(input)

    expect(result.id).toEqual(addressAt(0))
    expect((await first.store.getAddress(addressAt(0)))!.xpub_id).not.toEqual(
      (second.provider as any).xpub_.id
    )
  })

  describe("credits", () => {
    const creditsOf = async (options: Partial<BsvOptions>) => {
      const { provider, store } = buildProvider(options)

      await seed(store, row())

      return ((await provider.getPaymentStatus(sessionInput())).data as BsvPaymentData).credits
    }

    it("shows the WhatsOnChain credit by default", async () => {
      expect(await creditsOf({})).toEqual(["Powered by WhatsOnChain"])
    })

    it("still shows it when only the chain entry has a key, because prices use it without one", async () => {
      expect(
        await creditsOf({ chainProviders: [{ name: "whatsonchain", apiKey: "k" }] })
      ).toEqual(["Powered by WhatsOnChain"])
    })

    it("drops it when every WhatsOnChain entry has a key or is left out", async () => {
      expect(
        await creditsOf({
          chainProviders: [{ name: "whatsonchain", apiKey: "k" }],
          priceProviders: ["bananablocks", { name: "whatsonchain", apiKey: "k" }],
        })
      ).toEqual([])
      expect(
        await creditsOf({ chainProviders: ["bananablocks"], priceProviders: ["bananablocks"] })
      ).toEqual([])
    })
  })
})
