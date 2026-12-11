import { Utils } from "@bsv/sdk"

import { parseXpub } from "../xpub"

// BIP32 test vector 1, chain m/0H/1/2H, private serialization.
const XPRV =
  "xprv9z4pot5VBttmtdRTWfWQmoH1taj2axGVzFqSb8C9xaxKymcFzXBDptWmT7FwuEzG3ryjH4ktypQSAewRiNMjANTtpgP4mLTj34bhnZX7UiM"

function withVersion(key: string, version: string): string {
  const { data } = Utils.fromBase58Check(key, "hex", 4) as { data: string }

  return Utils.toBase58Check(Utils.toArray(data, "hex"), Utils.toArray(version, "hex"))
}

describe("xpub validation: private key data", () => {
  it("refuses private key data under the public version bytes", () => {
    const disguised = withVersion(XPRV, "0488b21e")

    expect(disguised.startsWith("xpub")).toBe(true)
    expect(() => parseXpub(disguised)).toThrow()
  })

  it("refuses SLIP-132 style private versions", () => {
    for (const version of ["049d7878", "04b2430c"]) {
      expect(() => parseXpub(withVersion(XPRV, version))).toThrow()
    }
  })
})
