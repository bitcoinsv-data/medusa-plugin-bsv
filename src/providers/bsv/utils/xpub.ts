import { createHash } from "node:crypto"

import HD from "@bsv/sdk/compat/HD"
import { Hash, P2PKH, Utils } from "@bsv/sdk"

const MAINNET_PUBLIC = "0488b21e"
const MAINNET_PRIVATE = "0488ade4"
const TESTNET_PUBLIC = "043587cf"
const TESTNET_PRIVATE = "04358394"

/** Address version bytes of pay-to-public-key-hash on the live and the test network. */
const MAINNET_ADDRESS = "00"
const TESTNET_ADDRESS = "6f"

/** The BSV network a key belongs to: `xpub` runs live, `tpub` runs on the test network. */
export type BsvNetwork = "main" | "test"

/** Raised for a key that cannot be used. The message never repeats the key. */
export class XpubError extends Error {}

function invalidWallet(reason: string): never {
  throw new XpubError(`Invalid wallet format: ${reason}`)
}

export interface ParsedXpub {
  /** SHA-256 of the 78-byte serialization: names this account without revealing it. */
  id: string
  /** The key decides: a `tpub` is the test network, an `xpub` is live. */
  network: BsvNetwork
  account: HD
  /** The external chain of the account, M/0. */
  external: HD
}

export interface DerivedAddress {
  index: number
  address: string
  /** Hex of the locking script: OP_DUP OP_HASH160 <hash> OP_EQUALVERIFY OP_CHECKSIG. */
  script: string
}

/**
 * Checks an extended public key, at any depth, and prepares it for
 * derivation. The checks follow the serialization rules and test vectors of
 * BIP32. A private key is refused.
 */
export function parseXpub(value: unknown): ParsedXpub {
  if (typeof value !== "string" || !value.trim()) {
    invalidWallet("an extended public key is required")
  }

  const text = value.trim()
  let decoded: { prefix: string; data: string }

  try {
    decoded = Utils.fromBase58Check(text, "hex", 4) as {
      prefix: string
      data: string
    }
  } catch {
    invalidWallet("the checksum or the encoding is wrong")
  }

  const version = String(decoded.prefix).toLowerCase()

  if (version === MAINNET_PRIVATE || version === TESTNET_PRIVATE) {
    invalidWallet("this is a private key, paste the extended public key")
  }

  if (
    (version !== MAINNET_PUBLIC && version !== TESTNET_PUBLIC) ||
    decoded.data.length !== 74 * 2
  ) {
    invalidWallet("it is not a public key of 78 bytes")
  }

  const network: BsvNetwork = version === TESTNET_PUBLIC ? "test" : "main"
  let account: HD

  try {
    // The key library reads the live network's version bytes only: the
    // account is loaded with them, and the network is kept here.
    account = HD.fromString(
      Utils.toBase58Check(Utils.toArray(decoded.data, "hex"), Utils.toArray(MAINNET_PUBLIC, "hex"))
    )

    if (account.isPrivate() || !account.pubKey.validate()) {
      throw new Error("invalid")
    }
  } catch {
    invalidWallet("its public key or its depth data is wrong")
  }

  return {
    id: Utils.toHex(Hash.sha256(Utils.toArray(`${version}${decoded.data}`, "hex"))),
    network,
    account,
    external: account.deriveChild(0),
  }
}

/**
 * Receive address `index` of the account: M / 0 / index, as a pay-to-public-key-hash
 * address of the key's network (public derivation).
 */
export function deriveAddress(parsed: ParsedXpub, index: number): DerivedAddress {
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) {
    throw new XpubError("The address index is out of range.")
  }

  const child = parsed.external.deriveChild(index)
  const address = child.pubKey.toAddress(parsed.network === "test" ? "testnet" : "mainnet")

  return { index, address, script: scriptForAddress(address) }
}

/**
 * Hex of the bare pay-to-public-key-hash script of an address.
 * Throws for anything that is not a P2PKH address with a good checksum.
 */
export function scriptForAddress(address: string): string {
  if (!isP2pkhAddress(address)) {
    throw new XpubError("The address is not a P2PKH address.")
  }

  return new P2PKH().lock(address).toHex()
}

/**
 * The name an Electrum server knows an address by: the SHA-256 of its locking
 * script with the bytes reversed, as hex. Throws like `scriptForAddress`.
 */
export function scripthashForAddress(address: string): string {
  const script = Buffer.from(scriptForAddress(address), "hex")

  return createHash("sha256").update(script).digest().reverse().toString("hex")
}

/** A pay-to-public-key-hash address of the live or the test network, with a good checksum. */
export function isP2pkhAddress(address: unknown): address is string {
  if (typeof address !== "string" || address.length < 26 || address.length > 35) {
    return false
  }

  try {
    const { prefix, data } = Utils.fromBase58Check(address, "hex") as {
      prefix: string
      data: string
    }

    return (prefix === MAINNET_ADDRESS || prefix === TESTNET_ADDRESS) && data.length === 40
  } catch {
    return false
  }
}
