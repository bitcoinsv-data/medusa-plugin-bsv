#!/usr/bin/env node
// Prints the first 10 receive addresses of the account in BSV_XPUB, so they
// can be compared with the addresses the wallet shows. The key itself is
// never printed.
const { parseXpub, deriveAddress } = require("../.medusa/server/src/providers/bsv/utils/xpub")

try {
  const account = parseXpub(process.env.BSV_XPUB)

  console.log("Please check that your wallet is generating the same addresses as below.")

  for (let index = 0; index < 10; index += 1) {
    console.log(`0/${index}  ${deriveAddress(account, index).address}`)
  }

  console.log("If they don't, you may have set up your derivation scheme incorrectly.")
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
