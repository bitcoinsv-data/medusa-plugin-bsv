# Changelog

## 1.0.0 (2026-12-05)

First release.

- Bitcoin SV (BSV) payment provider for Medusa v2 (`pp_bsv_bsv`). Each checkout gets its own address, derived from the account extended public key (xpub) of the merchant's wallet. The money goes straight to that wallet, and no private key is ever needed.
- Payment link in the form `bitcoin:ADDRESS?sv&amount=AMOUNT`, with the plain address and amount in the session data for copy buttons.
- Addresses are handed out in order by a counter kept in the database. An address that already has transactions in its history is skipped.
- A warning in the log when an address is handed out and the 20 addresses before it have no payment we know of. It gives the number of that address and the range of unused numbers before it, once for each such range, so you know when to raise the wallet's gap limit or rescan the account.
- Prices from BananaBlocks and WhatsOnChain, refused when stale, and quotes with an expiry.
- A scheduled job reads the chain every 15 seconds through WhatsOnChain, BananaBlocks and Bitails, with automatic fallback, inside each service's documented limits shared across processes.
- Live payment detection over one ElectrumR line (`wss://sv2.satoshi.io:50004` by default, `electrum: false` turns it off). It tells us when an address we watch changes and when a block arrives, so orders appear in seconds. A notice never marks anything paid: we read the address ourselves a second later, with the same rules as any other read, and the 15 second job is the safety net. One process per shop holds the line, through a lease in the database.
- Order placed once a payment that covers the quote is seen. Capture needs two different data services: both must list the payment with the merchant's address and the same amount, put it in the same block, and count at least the required confirmations. `confirmations` is `1` or `2` (default `2`).
- A ledger of used outputs, so one output pays one order only. Part payments get a new address for the remainder, overpayments are flagged, and payments after settlement or cancellation are recorded for manual reconciliation.
- Store route to re-quote a payment session, admin order widget, a script that enables the provider in every region, and a command that prints the first addresses of an account for comparison with a wallet.
- Example checkout page and cart script, in the repository's `examples` folder.
