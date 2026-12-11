import { Utils } from "@bsv/sdk"

import { deriveAddress, parseXpub } from "../xpub"
import { XPUB } from "../../core/__tests__/helpers"

// The script reads the built plugin; in the tests the sources stand in for it.
jest.mock("../../../../../.medusa/server/src/providers/bsv/utils/xpub", () => jest.requireActual("../xpub"), {
  virtual: true,
})

function run(key: string | undefined) {
  const out: string[] = []
  const err: string[] = []
  const log = jest.spyOn(console, "log").mockImplementation((text) => void out.push(String(text)))
  const error = jest.spyOn(console, "error").mockImplementation((text) => void err.push(String(text)))
  const exit = jest.spyOn(process, "exit").mockImplementation((() => undefined) as never)
  const before = process.env.BSV_XPUB
  let code: unknown

  if (key === undefined) {
    delete process.env.BSV_XPUB
  } else {
    process.env.BSV_XPUB = key
  }

  try {
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      require("../../../../../bin/print-addresses.js")
    })
  } finally {
    code = exit.mock.calls[0]?.[0]
    log.mockRestore()
    error.mockRestore()
    exit.mockRestore()

    if (before === undefined) {
      delete process.env.BSV_XPUB
    } else {
      process.env.BSV_XPUB = before
    }
  }

  return { out, err, code }
}

describe("bsv-payment-addresses", () => {
  it("prints the first 10 receive addresses 0/0 to 0/9 between the two lines of the wallet check", () => {
    const { out, code } = run(XPUB)
    const account = parseXpub(XPUB)

    expect(code).toBeUndefined()
    expect(out).toEqual([
      "Please check that your wallet is generating the same addresses as below.",
      ...Array.from({ length: 10 }, (_, i) => `0/${i}  ${deriveAddress(account, i).address}`),
      "If they don't, you may have set up your derivation scheme incorrectly.",
    ])
  })

  it("never prints the key", () => {
    expect(run(XPUB).out.join("\n")).not.toContain(XPUB.slice(0, 20))
  })

  it("prints test network addresses for a tpub", () => {
    const tpub = Utils.toBase58Check(
      Utils.fromBase58Check(XPUB, undefined, 4).data as number[],
      [0x04, 0x35, 0x87, 0xcf]
    )
    const { out } = run(tpub)

    expect(out[1]).toMatch(/^0\/0  [mn][1-9A-HJ-NP-Za-km-z]{25,33}$/)
  })

  it("says what is wrong with a key, and exits with 1", () => {
    const missing = run(undefined)
    const bad = run("xpub123")

    expect(missing.err[0]).toMatch(/^Invalid wallet format: /)
    expect(missing.code).toBe(1)
    expect(bad.err[0]).toMatch(/^Invalid wallet format: /)
    expect(bad.code).toBe(1)
  })
})
