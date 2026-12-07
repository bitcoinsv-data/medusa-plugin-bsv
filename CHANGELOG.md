# Changelog

## 1.0.1 (2026-12-07)

Safety release. Each change follows an established payment processor.

- `paymentTolerance`, in percent from 0 to 100 (default 0), replaces the fraction `underpaymentTolerance`. Source: the BTCPay Server `paymentTolerance` setting. The old option keeps working when the new one is not set, and the server logs a deprecation warning once at start (removal in 2.0.0). Setting both is an options error.
- `overpaymentTolerance` now defaults to 0, so any excess shows the **Overpaid** flag. Source: the BTCPay Server exception "Paid over". The option stays.
- Every settled payment is read by transaction id every 2 minutes (one batched read for all due payments) until it has 6 confirmations (source: BitPay credits a merchant after six confirmations). If no data service finds its transaction on 3 reads in a row, at least 2 minutes apart, and at least two different services answer that they do not have it, the payment is marked invalid (source: the BTCPay Server **Invalid** state) and the admin order widget shows it. The mark is cleared if the transaction is found again. Medusa's payment and order status are never changed. New columns on `bsv_payment_address`: run `npx medusa db:migrate`.
- Alerts for unusual payments: invalid, money for a deleted payment session, money whose order was not placed in 3 days, late or extra money on a settled or canceled address, and overpayments. Each one is an error line in the log, an event `bsv.payment.attention` and an admin feed notification, once per payment and kind (source: BTCPay Server's Unusual invoices and notifications). The deleted-session alert is raised when the session is deleted, not when a payment is only canceled.
- The overpayment log line is now an alert, raised when the payment settles.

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
