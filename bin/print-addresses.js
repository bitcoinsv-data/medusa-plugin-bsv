#!/usr/bin/env node
// Prints the first receive addresses of the account in BSV_XPUB, so they can
// be compared with the addresses the wallet shows before going live.
// The key itself is never printed.
const { parseXpub, deriveAddress } = require("../.medusa/server/src/providers/bsv/utils/xpub")

try {
  const account = parseXpub(process.env.BSV_XPUB)

  for (let index = 0; index < 5; index += 1) {
    console.log(`0/${index}  ${deriveAddress(account, index).address}`)
  }
} catch (error) {
  console.error(error.message)
  process.exit(1)
}
