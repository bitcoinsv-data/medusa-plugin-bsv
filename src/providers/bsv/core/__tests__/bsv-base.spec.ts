import { Utils } from "@bsv/sdk"
import { PaymentActions, PaymentSessionStatus } from "@medusajs/framework/utils"

import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import {
  bsvProviders,
  deprecationWarning,
  electrumFor,
  networkFor,
  priceLimits,
  settingsFor,
} from "../settings"
import { PriceUnavailableError } from "../../utils/rates"
import BsvProviderService from "../../services/bsv-provider"
import { BsvOptions, BsvPaymentData, BsvPaymentStatus } from "../../types"
import {
  account,
  addressAt,
  baseOptions,
  buildContainer,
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
      ).toThrow(/^An xpub is required in the BSV provider's options$/)
    })

    it("accepts a test network key (tpub) and runs the provider on the test network", () => {
      const tpub = Utils.toBase58Check(
        Utils.fromBase58Check(XPUB, undefined, 4).data as number[],
        [0x04, 0x35, 0x87, 0xcf]
      )

      expect(() => BsvProviderService.validateOptions({ xpub: tpub })).not.toThrow()
      expect(networkFor({ xpub: tpub })).toBe("test")
      expect(networkFor({ xpub: XPUB })).toBe("main")
      // A key that cannot be read is not given a network.
      expect(() => networkFor({ xpub: "xpub123" })).toThrow(/^Invalid wallet format: /)
      expect(electrumFor({ xpub: tpub, electrum: {} })).toBe(false)
      expect(electrumFor({ xpub: tpub, electrum: { servers: ["wss://test.example:1"] } })).toEqual({
        servers: ["wss://test.example:1"],
        maxSubscriptions: 1000,
      })
    })

    it("refuses a private key without repeating it", () => {
      const xprv =
        "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi"

      try {
        BsvProviderService.validateOptions({ xpub: xprv })
        throw new Error("should have thrown")
      } catch (error) {
        expect((error as Error).message).toMatch(/^Invalid wallet format: .*private key/)
        expect((error as Error).message).not.toContain(xprv)
      }
    })

    it("refuses a key that is not valid", () => {
      expect(() =>
        BsvProviderService.validateOptions({ xpub: "xpub123" })
      ).toThrow(/^Invalid wallet format: /)
    })

    it("words any other error while reading the key as Invalid wallet format", () => {
      jest.isolateModules(() => {
        jest.doMock("../../utils/xpub", () => ({
          ...jest.requireActual("../../utils/xpub"),
          parseXpub: () => {
            throw new Error("Point is not on the curve")
          },
        }))

        const { validateOptions } = require("../settings")

        expect(() => validateOptions(baseOptions)).toThrow(/^Invalid wallet format: Point is not on the curve$/)
      })
      jest.dontMock("../../utils/xpub")
    })

    it("accepts a key at any depth", () => {
      expect(() =>
        BsvProviderService.validateOptions({
          xpub: "xpub68Gmy5EdvgibQVfPdqkBBCHxA5htiqg55crXYuXoQRKfDBFA1WEjWgP6LHhwBZeNK1VTsfTFUHCdrfp1bgwQ9xv5ski8PX9rL2dZXvgGDnw",
        })
      ).not.toThrow()
    })

    it("accepts a good key", () => {
      expect(() => BsvProviderService.validateOptions(baseOptions)).not.toThrow()
    })

    it("rejects a confirmation threshold above the final count", () => {
      expect(() =>
        BsvProviderService.validateOptions({ ...baseOptions, confirmations: 3 as never })
      ).toThrow("The BSV provider's confirmations option must be 0, 1, or 2")
    })

    it("accepts 0, 1 and 2 confirmations", () => {
      for (const confirmations of [0, 1, 2] as const) {
        expect(() =>
          BsvProviderService.validateOptions({ ...baseOptions, confirmations })
        ).not.toThrow()
      }
    })

    it("keeps the deprecated underpaymentTolerance working, and paymentTolerance wins when both are set", () => {
      expect(() =>
        BsvProviderService.validateOptions({ ...baseOptions, underpaymentTolerance: 0.01 })
      ).not.toThrow()
      expect(() =>
        BsvProviderService.validateOptions({
          ...baseOptions,
          paymentTolerance: 2,
          underpaymentTolerance: 0.01,
        })
      ).not.toThrow()
      expect(buildProvider({ paymentTolerance: 2, underpaymentTolerance: 0.01 }).provider.underpaymentTolerance).toBe(0.02)
      expect(buildProvider({ underpaymentTolerance: 0.01 }).provider.underpaymentTolerance).toBe(0.01)
    })

    it("logs one warning at start for the deprecated option, and none otherwise", () => {
      const message = "The `underpaymentTolerance` option is deprecated. Please use `paymentTolerance` instead."
      const old = buildProvider({ underpaymentTolerance: 0.01 })

      expect(old.container.logger.warn).toHaveBeenCalledTimes(1)
      expect(old.container.logger.warn).toHaveBeenCalledWith(message)
      expect(deprecationWarning({ ...baseOptions, paymentTolerance: 1, underpaymentTolerance: 0.01 })).toBe(message)
      expect(buildProvider({ paymentTolerance: 1 }).container.logger.warn).not.toHaveBeenCalled()
      expect(buildProvider({}).container.logger.warn).not.toHaveBeenCalled()
    })

    it("no longer warns about a short watchDays", () => {
      expect(buildProvider({ watchDays: 0.01 }).container.logger.warn).not.toHaveBeenCalled()
    })

    it("defaults the overpaymentTolerance to 0.05", () => {
      expect(buildProvider({}).provider.overpaymentTolerance).toBe(0.05)
    })

    it("rejects a tolerance outside of 0-1", () => {
      expect(() =>
        BsvProviderService.validateOptions({ ...baseOptions, underpaymentTolerance: 1.5 })
      ).toThrow(/fraction between 0 and 1/)
    })

    it("accepts a chainProviders list of one service", () => {
      for (const list of [["bitails"], ["bitails", "bitails"], [{ name: "whatsonchain", apiKey: "k" }]]) {
        expect(() =>
          BsvProviderService.validateOptions({ ...baseOptions, chainProviders: list as never })
        ).not.toThrow()
      }
    })

    it("accepts 0 confirmations and works with 1", () => {
      expect(() => BsvProviderService.validateOptions({ ...baseOptions, confirmations: 0 })).not.toThrow()
      expect(settingsFor({ ...baseOptions, confirmations: 0 }).confirmations).toBe(1)
      expect(settingsFor(baseOptions).confirmations).toBe(2)
    })

    it("keeps watchDays between one minute and 14 days", () => {
      expect(settingsFor({ ...baseOptions, watchDays: 0.0001 }).watchDays).toBe(1 / 1440)
      expect(settingsFor({ ...baseOptions, watchDays: 7.5 }).watchDays).toBe(7.5)
      expect(settingsFor({ ...baseOptions, watchDays: 30 }).watchDays).toBe(14)
      expect(() => BsvProviderService.validateOptions({ ...baseOptions, watchDays: -1 })).toThrow(/watchDays/)
    })

    it("keeps monitoringExpiration between 10 minutes and 24 days, 1440 by default", () => {
      expect(settingsFor(baseOptions).monitoringMinutes).toBe(1440)
      expect(settingsFor({ ...baseOptions, monitoringExpiration: 5 }).monitoringMinutes).toBe(10)
      expect(settingsFor({ ...baseOptions, monitoringExpiration: 40000 }).monitoringMinutes).toBe(34560)
      expect(() => BsvProviderService.validateOptions({ ...baseOptions, monitoringExpiration: 0 })).toThrow(
        "The BSV provider's monitoringExpiration option must be a positive number"
      )
    })

    it("warns once about limits on a price source, and takes them from the chainProviders entry", () => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined)
      const withPriceLimits = {
        ...baseOptions,
        priceProviders: [{ name: "coingecko", limits: { perMinute: 500 } } as never],
      }

      try {
        expect(() => BsvProviderService.validateOptions(withPriceLimits)).not.toThrow()
        expect(() => BsvProviderService.validateOptions(withPriceLimits)).not.toThrow()
        expect(warn).toHaveBeenCalledTimes(1)
        expect(warn).toHaveBeenCalledWith(
          "Option `limits` has no effect in priceProviders in BSV plugin. Set `limits` on the service's chainProviders entry."
        )
      } finally {
        warn.mockRestore()
      }

      // The key has no effect: price reads keep the chainProviders limits.
      expect(priceLimits(withPriceLimits)).toEqual({})
      expect(() =>
        BsvProviderService.validateOptions({
          ...baseOptions,
          chainProviders: [{ name: "bananablocks", limits: { perMinute: 200 } }],
        })
      ).not.toThrow()
      expect(
        priceLimits({
          ...baseOptions,
          chainProviders: [{ name: "whatsonchain", limits: { perSecond: 10 } }, "bitails"],
        })
      ).toEqual({ whatsonchain: { perSecond: 10 } })
    })

    it("finds a provider registered from a local path or as a module object", () => {
      const fs = require("fs")
      const os = require("os")
      const path = require("path")
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "bsv-project-"))

      fs.writeFileSync(path.join(root, "package.json"), "{}")
      fs.mkdirSync(path.join(root, "src", "providers", "bsv"), { recursive: true })
      fs.writeFileSync(
        path.join(root, "src", "providers", "bsv", "index.js"),
        'module.exports = { services: [{ identifier: "bsv" }] }'
      )
      jest.spyOn(process, "cwd").mockReturnValue(root)

      try {
        const config = {
          modules: [
            {
              resolve: "@medusajs/medusa/payment",
              options: {
                providers: [
                  { resolve: "./src/providers/bsv", id: "local", options: baseOptions },
                  { resolve: { services: [BsvProviderService] }, id: "object", options: baseOptions },
                  { resolve: "./src/providers/other", id: "other", options: baseOptions },
                ],
              },
            },
          ],
        }
        const container = { resolve: () => config } as never

        expect(bsvProviders(container).map((provider) => provider.hookName)).toEqual([
          "bsv_local",
          "bsv_object",
        ])
      } finally {
        jest.restoreAllMocks()
        fs.rmSync(root, { recursive: true, force: true })
      }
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

    it("is off by default, and `electrum: {}` turns it on with the default server", () => {
      expect(electrumFor(baseOptions)).toBe(false)
      expect(electrumFor({ ...baseOptions, electrum: {} })).toEqual({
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
      expect(() => check({ servers: [42] })).toThrow(
        "A server address in the BSV provider's electrum option must be a string"
      )
      expect(() => check({ maxSubscriptions: 0 })).toThrow(
        "The maxSubscriptions of the BSV provider's electrum option must be a positive integer"
      )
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
      expect(container.logger.warn).not.toHaveBeenCalled()
      expect(container.logger.error).not.toHaveBeenCalled()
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

    it("a wallet used elsewhere does not block checkout: 25 used addresses are passed over, with no log line", async () => {
      const used = new Set(Array.from({ length: 25 }, (_, i) => addressAt(i)))
      const { provider, container, store } = buildProvider({}, { reader: buildReader((a) => used.has(a)) })

      expect((await provider.initiatePayment(input)).id).toEqual(addressAt(25))
      expect(container.logger.warn).not.toHaveBeenCalled()
      expect(container.logger.error).not.toHaveBeenCalled()
      expect(await store.peekNextIndex(account.id)).toBe(26)
    })

    it("shows the shopper the payment service text, and logs the reason, when no address can be handed out", async () => {
      const { provider, container } = buildProvider({}, { reader: buildReader(() => true) })

      await expect(provider.initiatePayment(input)).rejects.toThrow(
        "The payment service is not available. Please try again shortly."
      )
      expect(container.logger.error).toHaveBeenCalledWith("BSV could not start: no unused address was found")
    })

    it("shows the same text, and logs the reason, when the address cannot be written", async () => {
      const { provider, store, container } = buildProvider()

      jest.spyOn(store, "insertAddress").mockRejectedValue(new Error("connection lost"))

      await expect(provider.initiatePayment(input)).rejects.toThrow(
        "The payment service is not available. Please try again shortly."
      )
      expect(container.logger.error).toHaveBeenCalledWith("BSV could not start: connection lost")
    })

    it("no longer asks a second opinion of the other services", async () => {
      const used = new Set(Array.from({ length: 25 }, (_, i) => addressAt(i)))
      const { provider, reader } = buildProvider({}, { reader: buildReader((a) => used.has(a)) })

      await provider.initiatePayment(input)

      for (const call of reader.addressHistory.mock.calls) {
        expect(call[1]).toBeUndefined()
      }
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
      ).rejects.toThrow(/^The price feeds do not quote KES, so BSV cannot price an amount in it\. Supported currencies: /)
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
      ).rejects.toThrow("Payment amount must be greater than 0, got 0 USD")
      await expect(
        provider.initiatePayment({ amount: 100, currency_code: "usd", data: {} })
      ).rejects.toThrow(/^BSV requires a Medusa payment session ID\.$/)
      expect(await store.peekNextIndex(account.id)).toBe(0)
    })

    it("does not spend an index when no price is available", async () => {
      const rates = buildRates()

      rates.getRate.mockRejectedValue(
        new PriceUnavailableError("BSV prices are not available right now. Please try again shortly.")
      )

      const { provider, store, container } = buildProvider({}, { rates })

      await expect(
        provider.initiatePayment({
          amount: 100,
          currency_code: "usd",
          data: { session_id: "payses_1" },
          context: { idempotency_key: "payses_1" },
        })
      ).rejects.toThrow(/prices are not available/)
      expect(await store.peekNextIndex(account.id)).toBe(0)
      expect(container.logger.error).toHaveBeenCalledWith(
        "BSV could not start: BSV prices are not available right now. Please try again shortly."
      )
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

    it("places the order once any payment is seen on the first address, however short", async () => {
      const { provider, store } = buildProvider()

      await seed(
        store,
        row({ status: "in_progress", confirmations: 0, txid: "tx", expected_satoshis: 1_000_000 })
      )
      await countOutput(store, addressAt(0), 1_000)

      const result = await provider.getPaymentStatus(sessionInput())

      expect(result.status).toEqual(PaymentSessionStatus.PENDING_AUTHORIZATION)
    })

    it("gives the satoshis counted on the active address, confirmed or not", async () => {
      const { provider, store } = buildProvider()

      await seed(store, row({ status: "in_progress", confirmations: 0, txid: "tx", expected_satoshis: 1_000_000 }))
      await countOutput(store, addressAt(0), 400_000)

      const data = (await provider.getPaymentStatus(sessionInput())).data as BsvPaymentData

      expect(data.seen_satoshis).toBe(400_000)
    })

    it("works with 1 confirmation when 0 is set: a full unconfirmed payment waits for its block", async () => {
      const { provider, store } = buildProvider({ confirmations: 0 })

      await seed(store, row({ status: "in_progress", confirmations: 0, txid: "tx" }))
      await countOutput(store, addressAt(0), 100_000)

      const result = await provider.getPaymentStatus(sessionInput())

      expect(result.status).toEqual(PaymentSessionStatus.PENDING_AUTHORIZATION)
      expect((result.data as BsvPaymentData).required_confirmations).toBe(1)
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

    it("does not count the outputs of an address that belongs to another session, and logs nothing", async () => {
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
      expect((result.data as BsvPaymentData).paid_fiat).toBe(0)
      expect(container.logger.error).not.toHaveBeenCalled()
    })

    it("keeps the lists of outputs out of the session data", async () => {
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

      const data = (await provider.getPaymentStatus(sessionInput())).data as Record<string, any>

      expect(Object.keys(data).sort()).toEqual(
        [
          "address", "amount_bsv", "bsv_price", "canceled_at", "captured_at", "confirmations",
          "credits", "currency_code", "expected_fiat", "expected_satoshis", "fiat_amount",
          "invalid", "overpaid", "paid_fiat", "paid_satoshis", "payment_status", "payment_uri",
          "payments", "price_locked_until", "required_confirmations", "seen_satoshis", "session_id",
          "txid", "underpaid",
        ].sort()
      )
      expect(Object.keys(data.payments[0]).sort()).toEqual(
        [
          "address", "bsv_price", "confirmations", "expected_fiat", "expected_satoshis",
          "paid_fiat", "paid_satoshis", "payment_status", "price_locked_until", "txid",
        ].sort()
      )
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

      const before = Date.now()
      const result = await provider.cancelPayment(sessionInput())
      const [canceled] = await store.listByKey("payses_1")

      expect((result.data as BsvPaymentData).canceled_at).toEqual(expect.any(Number))
      expect(canceled.status).toBe("canceled")
      // Young addresses are read at every run only while unpaid: a canceled
      // row is read once an hour, also under 3 days old.
      expect(canceled.next_check_at).toBeGreaterThanOrEqual(before + 60 * 60 * 1000)
      expect(canceled.next_check_at).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000)
      expect(canceled.watch_until).toBeGreaterThan(Date.now())

      const status = await provider.getPaymentStatus(sessionInput())

      expect(status.status).toEqual(PaymentSessionStatus.CANCELED)
    })

    it("reads a canceled row older than 3 days once an hour", async () => {
      const { provider, store } = buildProvider()
      const issued = Date.now() - 4 * 86_400_000

      await seed(store, row({ issued_at: issued, price_locked_until: issued + 600_000 }))

      const before = Date.now()

      await provider.cancelPayment(sessionInput())

      const [canceled] = await store.listByKey("payses_1")

      expect(canceled.next_check_at).toBeGreaterThanOrEqual(before + 60 * 60 * 1000)
      expect(canceled.next_check_at).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000)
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

    it("records an overpayment, and still completes the payment", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, settledRow({ paid_satoshis: 600_000, paid_fiat: 600, observed_seq: 2 }))
      openSession(container, store)

      const result = await provider.getWebhookActionAndData(event())

      expect(result.action).toEqual(PaymentActions.SUCCESSFUL)
      expect(persisted(container)).toEqual(
        expect.objectContaining({ paid_satoshis: 600_000, paid_fiat: 600, overpaid: true })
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

    it("credits the session the address was handed out for when two open sessions carry it", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, row({ observed_seq: 1, status: "in_progress" }))
      await countOutput(store, addressAt(0), 1_000)
      container.paymentSessionService.list.mockResolvedValue([
        { id: "payses_2", data: { address: addressAt(0) } },
        { id: "payses_1", data: { address: addressAt(0) } },
      ])

      const result = await provider.getWebhookActionAndData(event())

      expect(result.action).toEqual(PaymentActions.PENDING_AUTHORIZATION)
      expect(result.data).toEqual(expect.objectContaining({ session_id: "payses_1" }))
      expect(container.logger.error).not.toHaveBeenCalled()
      expect((await store.getAddress(addressAt(0)))!.session_id).toBe("payses_1")
    })

    it("credits a short payment whose session already shows the address for the remainder", async () => {
      const { provider, store, container } = buildProvider()

      // The page asked for the remainder before Medusa had handled the first payment.
      await seed(
        store,
        settledRow({ paid_satoshis: 40_000, paid_fiat: 40, observed_seq: 1 }),
        row({ id: NEXT(), derivation_index: 1, sequence_no: 1, fiat_amount: 60, expected_satoshis: 60_000 })
      )
      container.paymentSessionService.list.mockImplementation(async (filter: any) =>
        filter.data.address === NEXT() ? [{ id: "payses_1", data: { address: NEXT() } }] : []
      )

      const result = await provider.getWebhookActionAndData(event())

      expect(result.action).toEqual(PaymentActions.PENDING_AUTHORIZATION)
      expect((await store.getAddress(addressAt(0)))!.session_id).toBe("payses_1")
    })

    it("links nothing, with no line, when only another session carries the address", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, row({ observed_seq: 1, status: "in_progress" }))
      container.paymentSessionService.list.mockResolvedValue([
        { id: "payses_9", data: { address: addressAt(0) } },
      ])

      const result = await provider.getWebhookActionAndData(event())

      expect(result.action).toEqual(PaymentActions.NOT_SUPPORTED)
      expect(container.paymentSessionService.update).not.toHaveBeenCalled()
      expect(container.logger.error).not.toHaveBeenCalled()
      expect((await store.getAddress(addressAt(0)))!.session_id).toBeNull()
    })

    it("refuses a row with no payment session id", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, row({ observed_seq: 1, status: "in_progress", idempotency_key: null }))
      openSession(container, store)

      expect((await provider.getWebhookActionAndData(event())).action).toEqual(PaymentActions.NOT_SUPPORTED)
    })

    it("answers for an address of an earlier key this provider handed out", async () => {
      const { provider, store, container } = buildProvider()

      await seed(store, row({ observed_seq: 1, status: "in_progress", xpub_id: "earlier-key" }))
      await countOutput(store, addressAt(0), 1_000)
      openSession(container, store)

      expect((await provider.getWebhookActionAndData(event())).action).toEqual(PaymentActions.NOT_SUPPORTED)

      await store.setWindow("issuer:earlier-key", { value: "bsv_bsv" })

      expect((await provider.getWebhookActionAndData(event())).action).toEqual(
        PaymentActions.PENDING_AUTHORIZATION
      )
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

    it("shows the CoinGecko credit when CoinGecko gave the price", async () => {
      const { provider, store } = buildProvider()

      await seed(store, row({ price_source: "coingecko" }))

      expect(
        ((await provider.getPaymentStatus(sessionInput())).data as BsvPaymentData).credits
      ).toEqual(["Powered by CoinGecko"])
    })

    it("shows no credit for another price source, and none for WhatsOnChain", async () => {
      expect(await creditsOf({})).toEqual([])
      expect(await creditsOf({ chainProviders: ["whatsonchain", "bitails"], priceProviders: ["whatsonchain"] })).toEqual([])
    })
  })

  describe("test mode: a tpub key", () => {
    const tpub = Utils.toBase58Check(
      Utils.fromBase58Check(XPUB, undefined, 4).data as number[],
      [0x04, 0x35, 0x87, 0xcf]
    )
    const input = {
      amount: 100,
      currency_code: "usd",
      data: { session_id: "payses_1" },
      context: { idempotency_key: "payses_1" },
    }

    it("hands out test network addresses, and the same account on the live network gets its own", async () => {
      const test = buildProvider({ xpub: tpub })
      const live = buildProvider({})
      const result = await test.provider.initiatePayment(input)
      const data = result.data as BsvPaymentData

      expect(result.id).toMatch(/^[mn][1-9A-HJ-NP-Za-km-z]{25,33}$/)
      expect(data.address).toBe(result.id)
      expect(data.payment_uri).toBe(`bitcoin:${result.id}?sv&amount=${data.amount_bsv}`)
      expect((await test.store.getAddress(result.id))!.xpub_id).not.toBe(
        (live.provider as any).xpub_.id
      )
    })

    it("reads the test endpoints of the data services and keeps the live price sources", async () => {
      const provider = new BsvProviderService(buildContainer(), { xpub: tpub })

      ;(provider as any).store_ = new MemoryStore()

      const entries = ((provider as any).reader as { entries: { endpoint: string }[] }).entries

      expect(entries.map((entry) => entry.endpoint)).toEqual([
        "https://api.whatsonchain.com/v1/bsv/test",
        "https://test.bananablocks.com/api/v1/bsv/test",
        "https://test-api.bitails.io",
      ])
      expect(provider.requiredConfirmations).toBe(2)
    })

    it("recognises its own address in a payment event", async () => {
      const { provider, container } = buildProvider({ xpub: tpub })
      const result = await provider.initiatePayment(input)

      container.paymentSessionService.list.mockResolvedValue([{ id: "payses_1", data: { address: result.id } }])

      const action = await provider.getWebhookActionAndData({
        data: { address: result.id },
        rawData: "" as never,
        headers: {},
      } as never)

      expect(action.action).toBe(PaymentActions.PENDING)
    })
  })
})
