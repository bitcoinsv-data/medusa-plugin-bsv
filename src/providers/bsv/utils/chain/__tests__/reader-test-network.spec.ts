import { DEFAULT_BASE_URLS, ChainReader, TEST_BASE_URLS } from "../reader"
import { mockFetch, reader } from "./helpers"
import chainInfo from "../../__fixtures__/woc-chain-info.json"
import bitailsInfo from "../../__fixtures__/bitails-network-info.json"
import summary from "../../__fixtures__/bananablocks-stats-summary.json"

describe("the test network", () => {
  it("reads the test endpoints of the three services", () => {
    expect(TEST_BASE_URLS).toEqual({
      whatsonchain: "https://api.whatsonchain.com/v1/bsv/test",
      bananablocks: "https://test.bananablocks.com/api/v1",
      bitails: "https://test-api.bitails.io",
    })
    expect(DEFAULT_BASE_URLS.whatsonchain).toBe("https://api.whatsonchain.com/v1/bsv/main")
  })

  it("asks WhatsOnChain at its test endpoint", async () => {
    const { fetch, calls } = mockFetch({
      [`${TEST_BASE_URLS.whatsonchain}/chain/info`]: () => ({ body: chainInfo }),
    })
    const { reader: r } = reader({ providers: ["whatsonchain", "bitails"], network: "test", fetch })

    expect(await r.tip()).toEqual({ height: 905064, provider: "whatsonchain" })
    expect(calls.map((call) => call.url)).toEqual([`${TEST_BASE_URLS.whatsonchain}/chain/info`])
  })

  it("asks BananaBlocks at its test deployment, on the test route", async () => {
    const { fetch, calls } = mockFetch({
      [`${TEST_BASE_URLS.bananablocks}/stats/summary`]: () => ({ body: summary }),
    })
    const { reader: r } = reader({ providers: ["bananablocks", "bitails"], network: "test", fetch })

    expect(await r.tip()).toEqual({ height: 905064, provider: "bananablocks" })
    expect(calls.map((call) => call.url)).toEqual([`${TEST_BASE_URLS.bananablocks}/stats/summary`])

    const txs = mockFetch({ [`${TEST_BASE_URLS.bananablocks}/bsv/test/txs`]: () => ({ body: [] }) })
    const again = reader({ providers: ["bananablocks", "bitails"], network: "test", fetch: txs.fetch })

    await again.reader.confirmTransactions(["aa".repeat(32)])
    expect(txs.calls[0].url).toBe(`${TEST_BASE_URLS.bananablocks}/bsv/test/txs`)
  })

  it("asks Bitails at its test API", async () => {
    const { fetch, calls } = mockFetch({
      [`${TEST_BASE_URLS.bitails}/network/info`]: () => ({ body: bitailsInfo }),
    })
    const { reader: r } = reader({ providers: ["bitails", "whatsonchain"], network: "test", fetch })

    expect(await r.tip()).toEqual({ height: 747778, provider: "bitails" })
    expect(calls.map((call) => call.url)).toEqual([`${TEST_BASE_URLS.bitails}/network/info`])
  })

  it("keeps two different services for a capture, as on the live network", () => {
    const { reader: r } = reader({ network: "test", fetch: mockFetch({}).fetch })

    expect(r.order).toEqual(["whatsonchain", "bananablocks", "bitails"])
    expect(r).toBeInstanceOf(ChainReader)
  })

  it("keeps a base URL given for testing, whatever the network", async () => {
    const { fetch, calls } = mockFetch({ "http://stub.test/chain/info": () => ({ body: chainInfo }) })
    const { reader: r } = reader({
      providers: [{ name: "whatsonchain", baseUrl: "http://stub.test" }, "bitails"],
      network: "test",
      fetch,
    })

    await r.tip()
    expect(calls[0].url).toBe("http://stub.test/chain/info")
  })
})
