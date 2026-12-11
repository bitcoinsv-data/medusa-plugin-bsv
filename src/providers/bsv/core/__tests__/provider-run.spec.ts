import { Utils } from "@bsv/sdk"

import { MemoryStore } from "../../../../modules/bsv-payment/__tests__/memory-store"
import { DEFAULT_BASE_URLS, TEST_BASE_URLS } from "../../utils/chain/reader"
import { sharedParts } from "../provider-run"
import { XPUB } from "./helpers"

const TPUB = Utils.toBase58Check(
  Utils.fromBase58Check(XPUB, undefined, 4).data as number[],
  [0x04, 0x35, 0x87, 0xcf]
)

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

async function urlsAsked(hookName: string, xpub: string): Promise<string[]> {
  const asked: string[] = []
  const original = global.fetch

  global.fetch = jest.fn(async (input: unknown) => {
    asked.push(String(input))
    throw new Error("offline")
  }) as unknown as typeof fetch

  try {
    const parts = sharedParts({ hookName, options: { xpub } }, new MemoryStore(), logger)

    await parts.reader.tip()
  } finally {
    global.fetch = original
  }

  return asked
}

describe("the reader of the check job", () => {
  it("reads the test endpoints for a tpub", async () => {
    const asked = await urlsAsked("bsv_test_network", TPUB)
    const testBases = Object.values(TEST_BASE_URLS)

    expect(asked.length).toBeGreaterThan(0)
    expect(asked.every((url) => testBases.some((base) => url.startsWith(base)))).toBe(true)
  })

  it("reads the live endpoints for an xpub", async () => {
    const asked = await urlsAsked("bsv_live_network", XPUB)
    const liveBases = Object.values(DEFAULT_BASE_URLS)

    expect(asked.length).toBeGreaterThan(0)
    expect(asked.every((url) => liveBases.some((base) => url.startsWith(base)))).toBe(true)
  })
})
