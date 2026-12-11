import HD from "@bsv/sdk/compat/HD"
import { Hash, PublicKey, Utils } from "@bsv/sdk"

import {
  deriveAddress,
  isP2pkhAddress,
  parseXpub,
  scriptForAddress,
  scripthashForAddress,
  XpubError,
} from "../xpub"

// Public BIP32 test vectors.
const V1_M0H =
  "xpub68Gmy5EdvgibQVfPdqkBBCHxA5htiqg55crXYuXoQRKfDBFA1WEjWgP6LHhwBZeNK1VTsfTFUHCdrfp1bgwQ9xv5ski8PX9rL2dZXvgGDnw"
const V1_M0H_1 =
  "xpub6ASuArnXKPbfEwhqN6e3mwBcDTgzisQN1wXN9BJcM47sSikHjJf3UFHKkNAWbWMiGj7Wf5uMash7SyYq527Hqck2AxYysAA7xmALppuCkwQ"
const V1_ACCOUNT =
  "xpub6D4BDPcP2GT577Vvch3R8wDkScZWzQzMMUm3PWbmWvVJrZwQY4VUNgqFJPMM3No2dFDFGTsxxpG5uJh7n7epu4trkrX7x7DogT5Uv6fcLW5"
const V1_ACCOUNT_2 =
  "xpub6FHa3pjLCk84BayeJxFW2SP4XRrFd1JYnxeLeU8EqN3vDfZmbqBqaGJAyiLjTAwm6ZLRQUMv1ZACTj37sR62cfN7fe5JnJ7dh8zL4fiyLHV"
const V1_ACCOUNT_2_BILLION =
  "xpub6H1LXWLaKsWFhvm6RVpEL9P4KfRZSW7abD2ttkWP3SSQvnyA8FSVqNTEcYFgJS2UaFcxupHiYkro49S8yGasTvXEYBVPamhGW6cFJodrTHy"
const V1_XPRV_ROOT =
  "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHi"
const V1_ROOT =
  "xpub661MyMwAqRbcFtXgS5sYJABqqG9YLmC4Q1Rdap9gSE8NqtwybGhePY2gZ29ESFjqJoCu1Rupje8YtGqsefD265TMg7usUDFdp6W1EGMcet8"
const V2_M =
  "xpub661MyMwAqRbcFW31YEwpkMuc5THy2PSt5bDMsktWQcFF8syAmRUapSCGu8ED9W6oDMSgv6Zz8idoc4a6mr8BDzTJY47LJhkJ8UB7WEGuduB"
const V2_M0 =
  "xpub69H7F5d8KSRgmmdJg2KhpAK8SR3DjMwAdkxj3ZuxV27CprR9LgpeyGmXUbC6wb7ERfvrnKZjXoUmmDznezpbZb7ap6r1D3tgFxHmwMkQTPH"
const V2_HARD =
  "xpub6ASAVgeehLbnwdqV6UKMHVzgqAG8Gr6riv3Fxxpj8ksbH9ebxaEyBLZ85ySDhKiLDBrQSARLq1uNRts8RuJiHjaDMBU4Zn9h8LZNnBC5y4a"
const V2_HARD_1 =
  "xpub6DF8uhdarytz3FWdA8TvFSvvAh8dP3283MY7p2V4SeE2wyWmG5mg5EwVvmdMVCQcoNJxGoWaU9DCWh89LojfZ537wTfunKau47EL2dhHKon"

const VECTOR_5 = [
  "xpub661MyMwAqRbcEYS8w7XLSVeEsBXy79zSzH1J8vCdxAZningWLdN3zgtU6LBpB85b3D2yc8sfvZU521AAwdZafEz7mnzBBsz4wKY5fTtTQBm",
  "xprv9s21ZrQH143K24Mfq5zL5MhWK9hUhhGbd45hLXo2Pq2oqzMMo63oStZzFGTQQD3dC4H2D5GBj7vWvSQaaBv5cxi9gafk7NF3pnBju6dwKvH",
  "xpub661MyMwAqRbcEYS8w7XLSVeEsBXy79zSzH1J8vCdxAZningWLdN3zgtU6Txnt3siSujt9RCVYsx4qHZGc62TG4McvMGcAUjeuwZdduYEvFn",
  "xprv9s21ZrQH143K24Mfq5zL5MhWK9hUhhGbd45hLXo2Pq2oqzMMo63oStZzFGpWnsj83BHtEy5Zt8CcDr1UiRXuWCmTQLxEK9vbz5gPstX92JQ",
  "xpub661MyMwAqRbcEYS8w7XLSVeEsBXy79zSzH1J8vCdxAZningWLdN3zgtU6N8ZMMXctdiCjxTNq964yKkwrkBJJwpzZS4HS2fxvyYUA4q2Xe4",
  "xprv9s21ZrQH143K24Mfq5zL5MhWK9hUhhGbd45hLXo2Pq2oqzMMo63oStZzFAzHGBP2UuGCqWLTAPLcMtD9y5gkZ6Eq3Rjuahrv17fEQ3Qen6J",
  "xprv9s2SPatNQ9Vc6GTbVMFPFo7jsaZySyzk7L8n2uqKXJen3KUmvQNTuLh3fhZMBoG3G4ZW1N2kZuHEPY53qmbZzCHshoQnNf4GvELZfqTUrcv",
  "xpub661no6RGEX3uJkY4bNnPcw4URcQTrSibUZ4NqJEw5eBkv7ovTwgiT91XX27VbEXGENhYRCf7hyEbWrR3FewATdCEebj6znwMfQkhRYHRLpJ",
  "xprv9s21ZrQH4r4TsiLvyLXqM9P7k1K3EYhA1kkD6xuquB5i39AU8KF42acDyL3qsDbU9NmZn6MsGSUYZEsuoePmjzsB3eFKSUEh3Gu1N3cqVUN",
  "xpub661MyMwAuDcm6CRQ5N4qiHKrJ39Xe1R1NyfouMKTTWcguwVcfrZJaNvhpebzGerh7gucBvzEQWRugZDuDXjNDRmXzSZe4c7mnTK97pTvGS8",
  "DMwo58pR1QLEFihHiXPVykYB6fJmsTeHvyTp7hRThAtCX8CvYzgPcn8XnmdfHGMQzT7ayAmfo4z3gY5KfbrZWZ6St24UVf2Qgo6oujFktLHdHY4",
  "DMwo58pR1QLEFihHiXPVykYB6fJmsTeHvyTp7hRThAtCX8CvYzgPcn8XnmdfHPmHJiEDXkTiJTVV9rHEBUem2mwVbbNfvT2MTcAqj3nesx8uBf9",
  "xprv9s21ZrQH143K24Mfq5zL5MhWK9hUhhGbd45hLXo2Pq2oqzMMo63oStZzF93Y5wvzdUayhgkkFoicQZcP3y52uPPxFnfoLZB21Teqt1VvEHx",
  "xprv9s21ZrQH143K24Mfq5zL5MhWK9hUhhGbd45hLXo2Pq2oqzMMo63oStZzFAzHGBP2UuGCqWLTAPLcMtD5SDKr24z3aiUvKr9bJpdrcLg1y3G",
  "xpub661MyMwAqRbcEYS8w7XLSVeEsBXy79zSzH1J8vCdxAZningWLdN3zgtU6Q5JXayek4PRsn35jii4veMimro1xefsM58PgBMrvdYre8QyULY",
  "xprv9s21ZrQH143K3QTDL4LXw2F7HEK3wJUD2nW2nRk4stbPy6cq3jPPqjiChkVvvNKmPGJxWUtg6LnF5kejMRNNU3TGtRBeJgk33yuGBxrMPHL",
]

/** Public key and chain code of an extended key, from its serialization. */
const keyAndChain = (xpub: string) => {
  const bytes = Utils.fromBase58Check(xpub, undefined, 4).data as number[]
  // depth(1) fingerprint(4) child(4) chain code(32) key(33)
  return {
    chain: Utils.toHex(bytes.slice(9, 41)),
    key: Utils.toHex(bytes.slice(41, 74)),
  }
}

describe("parseXpub", () => {
  it("accepts the account key of BIP32 test vector 1 (m/0H/1/2H)", () => {
    const parsed = parseXpub(V1_ACCOUNT)

    expect(parsed.account.depth).toBe(3)
    expect(parsed.network).toBe("main")
    expect(parsed.id).toMatch(/^[0-9a-f]{64}$/)
    expect(parsed.id).not.toContain(V1_ACCOUNT.slice(0, 12))
  })

  it("refuses every key of BIP32 test vector 5", () => {
    for (const key of VECTOR_5) {
      expect(() => parseXpub(key)).toThrow(XpubError)
    }
  })

  it("refuses a private key without repeating it", () => {
    try {
      parseXpub(V1_XPRV_ROOT)
      throw new Error("should have thrown")
    } catch (error) {
      expect((error as Error).message).toMatch(/^Invalid wallet format: .*private key/)
      expect((error as Error).message).not.toContain(V1_XPRV_ROOT)
    }
  })

  it("refuses a test network private key (tprv)", () => {
    const bytes = Utils.fromBase58Check(V1_XPRV_ROOT, undefined, 4).data as number[]
    const tprv = Utils.toBase58Check(bytes, [0x04, 0x35, 0x83, 0x94])

    expect(() => parseXpub(tprv)).toThrow(/^Invalid wallet format: .*private key/)
  })

  it("gives every unreadable key the same plain form", () => {
    expect(() => parseXpub("")).toThrow(/^Invalid wallet format: /)
    expect(() => parseXpub("not a key")).toThrow(/^Invalid wallet format: /)
    expect(() => parseXpub(VECTOR_5[1])).toThrow(/^Invalid wallet format: /)
  })

  it("accepts a key of any depth", () => {
    expect(parseXpub(V1_ROOT).account.depth).toBe(0)
    expect(parseXpub(V1_M0H).account.depth).toBe(1)
    expect(parseXpub(V1_M0H_1).account.depth).toBe(2)
    expect(parseXpub(V1_ACCOUNT_2).account.depth).toBe(4)
  })

  it("derives receive addresses M/0/i from the key as it is given, at any depth", () => {
    const parsed = parseXpub(V1_ROOT)
    const expected = HD.fromString(V1_ROOT).deriveChild(0).deriveChild(3)

    expect(deriveAddress(parsed, 3).address).toBe(expected.pubKey.toAddress("mainnet"))
  })

  it("runs a test network key (tpub) in test mode, at any depth", () => {
    const asTest = (key: string) =>
      Utils.toBase58Check(
        Utils.fromBase58Check(key, undefined, 4).data as number[],
        [0x04, 0x35, 0x87, 0xcf]
      )
    const tpub = asTest(V1_ACCOUNT)
    const parsed = parseXpub(tpub)
    const live = parseXpub(V1_ACCOUNT)

    expect(tpub.startsWith("tpub")).toBe(true)
    expect(parsed.network).toBe("test")
    expect(parsed.account.depth).toBe(3)
    expect(parseXpub(asTest(V1_ROOT)).network).toBe("test")
    // The same account on the two networks is two different accounts.
    expect(parsed.id).not.toBe(live.id)

    const address = deriveAddress(parsed, 0)

    expect(address.address).toMatch(/^[mn][1-9A-HJ-NP-Za-km-z]{25,33}$/)
    expect(address.address).toBe(
      HD.fromString(V1_ACCOUNT).deriveChild(0).deriveChild(0).pubKey.toAddress("testnet")
    )
    // The script is the one of the live address of the same key.
    expect(address.script).toBe(deriveAddress(live, 0).script)
    expect(scriptForAddress(address.address)).toBe(address.script)
    expect(isP2pkhAddress(address.address)).toBe(true)
  })

  it("refuses empty and non-string values", () => {
    expect(() => parseXpub("")).toThrow(XpubError)
    expect(() => parseXpub(undefined)).toThrow(XpubError)
    expect(() => parseXpub(42)).toThrow(XpubError)
  })
})

describe("public derivation", () => {
  const child = (parent: string, index: number) =>
    HD.fromString(parent).deriveChild(index).toString()

  it("matches the children documented in BIP32", () => {
    expect(child(V1_M0H, 1)).toBe(V1_M0H_1)
    expect(child(V1_ACCOUNT, 2)).toBe(V1_ACCOUNT_2)
    expect(child(V1_ACCOUNT_2, 1000000000)).toBe(V1_ACCOUNT_2_BILLION)
    expect(child(V2_M, 0)).toBe(V2_M0)
    expect(child(V2_HARD, 1)).toBe(V2_HARD_1)
  })

  it("matches the documented key and chain code", () => {
    const derived = HD.fromString(V1_ACCOUNT).deriveChild(2)
    const expected = keyAndChain(V1_ACCOUNT_2)

    expect(Utils.toHex(derived.chainCode)).toBe(expected.chain)
    expect(derived.pubKey.toString()).toBe(expected.key)
  })

  it("derives receive addresses on M/0/i", () => {
    const parsed = parseXpub(V1_ACCOUNT)
    const first = deriveAddress(parsed, 0)
    const expectedKey = HD.fromString(V1_ACCOUNT).deriveChild(0).deriveChild(0)

    expect(first.address).toBe(expectedKey.pubKey.toAddress("mainnet"))
    expect(first.address).toMatch(/^1[1-9A-HJ-NP-Za-km-z]{25,33}$/)
    expect(deriveAddress(parsed, 1).address).not.toBe(first.address)
    expect(deriveAddress(parsed, 0).address).toBe(first.address)
    expect(first.script).toBe(scriptForAddress(first.address))
  })

  it("refuses an index outside the non-hardened range", () => {
    const parsed = parseXpub(V1_ACCOUNT)

    expect(() => deriveAddress(parsed, -1)).toThrow(XpubError)
    expect(() => deriveAddress(parsed, 0x80000000)).toThrow(XpubError)
  })
})

describe("addresses and scripts", () => {
  it("encodes the documented public key as a P2PKH address", () => {
    const key = PublicKey.fromString(
      "0250863ad64a87ae8a2fe83c1af1a8403cb53f53e486d8511dad8a04887e5b2352"
    )

    expect(Utils.toHex(Hash.hash160(key.encode(true) as number[]))).toBe(
      "f54a5851e9372b87810a8e60cdd2e7cfd80b6e31"
    )
    expect(key.toAddress("mainnet")).toBe("1PMycacnJaSqwwJqjawXBErnLsZ7RkXUAs")
    expect(scriptForAddress("1PMycacnJaSqwwJqjawXBErnLsZ7RkXUAs")).toBe(
      "76a914f54a5851e9372b87810a8e60cdd2e7cfd80b6e3188ac"
    )
  })

  it("turns documented addresses into their documented scripts", () => {
    expect(scriptForAddress("16ZqP5Tb22KJuvSAbjNkoiZs13mmRmexZA")).toBe(
      "76a9143d0e5368bdadddca108a0fe44739919274c726c788ac"
    )
    expect(scriptForAddress("17fm4xevwDh3XRHv9UoqYrVgPMbwcGHsUs")).toBe(
      "76a914492558fb8ca71a3591316d095afc0f20ef7d42f788ac"
    )
  })

  it("accepts a live or test network P2PKH address and refuses a bad checksum or anything else", () => {
    expect(isP2pkhAddress("16ZqP5Tb22KJuvSAbjNkoiZs13mmRmexZA")).toBe(true)
    expect(isP2pkhAddress("mipcBbFg9gMiCh81Kj8tqqdgoZub1ZJRfn")).toBe(true)
    expect(isP2pkhAddress("16ZqP5Tb22KJuvSAbjNkoiZs13mmRmexZB")).toBe(false)
    expect(isP2pkhAddress("")).toBe(false)
    expect(isP2pkhAddress(undefined)).toBe(false)
    expect(() => scriptForAddress("not an address")).toThrow(XpubError)
  })
})

describe("script hashes", () => {
  it("gives the hash of the satoshi.io guide for its example address", () => {
    // ElectrumR over WSS, "Script hashes": script 76a914119b...88ac
    expect(scripthashForAddress("12c6DSiU4Rq3P4ZxziKxzrL5LmMBrzjrJX")).toBe(
      "55f4cd3dabddd62707b374f69f66b97f5f53dac5b204bd6c09dcad39b54862d1"
    )
  })

  it("gives the hash of the Electrum protocol document for the genesis address", () => {
    // Electrum protocol basics, "Script Hashes": SHA-256 of the script, reversed
    expect(scripthashForAddress("1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa")).toBe(
      "8b01df4e368ea28f8dc0423bcf7a4923e3a12d307c875e47a0cfbf90b5c39161"
    )
  })

  it("refuses what is not a P2PKH address", () => {
    expect(() => scripthashForAddress("not an address")).toThrow(XpubError)
  })
})
