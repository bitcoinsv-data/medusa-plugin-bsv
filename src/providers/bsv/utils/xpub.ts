import { createHash } from "node:crypto"

import HD from "@bsv/sdk/compat/HD"
import { Hash, P2PKH, Utils } from "@bsv/sdk"

const MAINNET_PUBLIC = "0488b21e"
const MAINNET_PRIVATE = "0488ade4"
const TESTNET_VERSIONS = ["043587cf", "04358394"]

/** BIP44 account level: m / purpose' / coin_type' / account'. */
const ACCOUNT_DEPTH = 3

/** Wallets stop scanning after this many unused addresses in a row. */
export const GAP_LIMIT = 20

/** Raised for a key that cannot be used. The message never repeats the key. */
export class XpubError extends Error {}

export interface ParsedXpub {
  /** SHA-256 of the 78-byte serialization: names this account without revealing it. */
  id: string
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
 * Checks an account extended public key and prepares it for derivation.
 * The checks follow the serialization rules and test vectors of BIP32.
 */
export function parseXpub(value: unknown): ParsedXpub {
  if (typeof value !== "string" || !value.trim()) {
    throw new XpubError("An extended public key (xpub) is required.")
  }

  const text = value.trim()
  let decoded: { prefix: string; data: string }

  try {
    decoded = Utils.fromBase58Check(text, "hex", 4) as {
      prefix: string
      data: string
    }
  } catch {
    throw new XpubError(
      "The extended public key is not valid: the checksum or the encoding is wrong."
    )
  }

  const version = String(decoded.prefix).toLowerCase()

  if (version === MAINNET_PRIVATE) {
    throw new XpubError("Paste the extended public key, not the private key.")
  }

  if (TESTNET_VERSIONS.includes(version)) {
    throw new XpubError(
      "This is a test network key. Paste the extended public key of a mainnet wallet account."
    )
  }

  if (version !== MAINNET_PUBLIC || decoded.data.length !== 74 * 2) {
    throw new XpubError(
      "The extended public key is not valid: it is not a mainnet public key of 78 bytes."
    )
  }

  let account: HD

  try {
    account = HD.fromString(text)

    if (account.isPrivate() || !account.pubKey.validate()) {
      throw new Error("invalid")
    }
  } catch {
    throw new XpubError(
      "The extended public key is not valid: its public key or its depth data is wrong."
    )
  }

  if (account.depth !== ACCOUNT_DEPTH) {
    throw new XpubError(
      `Paste the extended public key of a wallet account (depth ${ACCOUNT_DEPTH}). This key has depth ${account.depth}.`
    )
  }

  return {
    id: Utils.toHex(Hash.sha256(account.toBinary())),
    account,
    external: account.deriveChild(0),
  }
}

/**
 * Receive address `index` of the account: M / 0 / index, as a mainnet
 * pay-to-public-key-hash address (BIP44 external chain, public derivation).
 */
export function deriveAddress(parsed: ParsedXpub, index: number): DerivedAddress {
  if (!Number.isInteger(index) || index < 0 || index >= 0x80000000) {
    throw new XpubError("The address index is out of range.")
  }

  const child = parsed.external.deriveChild(index)
  const address = child.pubKey.toAddress("mainnet")

  return { index, address, script: scriptForAddress(address) }
}

/**
 * Hex of the bare pay-to-public-key-hash script of a mainnet address.
 * Throws for anything that is not a mainnet P2PKH address with a good checksum.
 */
export function scriptForAddress(address: string): string {
  if (!isMainnetP2pkhAddress(address)) {
    throw new XpubError("The address is not a mainnet P2PKH address.")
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

export function isMainnetP2pkhAddress(address: unknown): address is string {
  if (typeof address !== "string" || address.length < 26 || address.length > 35) {
    return false
  }

  try {
    const { prefix, data } = Utils.fromBase58Check(address, "hex") as {
      prefix: string
      data: string
    }

    return prefix === "00" && data.length === 40
  } catch {
    return false
  }
}
