# Changelog

## 2.0.0

The data a storefront reads from the payment session changes, so this is a major version. No database migration is needed.

- Payment session data: `price_source`, `late_outputs` and `rejected_outputs` are gone, and each entry of `payments` no longer has `outputs`, `late_outputs`, `canceled` or `invalid`. The fields a storefront needs stay: `address`, `amount_bsv`, `payment_uri`, `expected_fiat`, `expected_satoshis`, `bsv_price`, `price_locked_until`, `payment_status`, `confirmations`, `required_confirmations`, `paid_satoshis`, `paid_fiat`, `txid`, `underpaid`, `overpaid`, `invalid`, `payments`, `captured_at` and `canceled_at`. The lists of outputs are read by the admin order page from a new route, `GET /admin/bsv/orders/:id`. Sessions saved by 1.0.1 keep their extra fields until the next time they are written, and nothing reads them.
- `credits` holds `Powered by CoinGecko` only when CoinGecko gave the price, and is empty otherwise. The WhatsOnChain credit is gone.
- A test network key (`tpub...`) runs the provider in test mode, and an `xpub...` runs it live. Keys of any depth are accepted. A key that cannot be read gives `Invalid wallet format: {reason}`. Prices still come from the live price sources in test mode.
- `confirmations` accepts `0`, `1` or `2` (default `2`). With `0`, a payment is captured as soon as it is seen and covers the quote.
- `priceProviders` defaults to `["coingecko", "bananablocks"]`. CoinGecko quotes more currencies, so more carts can pay with BSV. WhatsOnChain is no longer a default price source; list it in `priceProviders` to use it.
- `electrum` is off by default. Set `electrum: {}` to turn the live link on with `wss://sv2.satoshi.io:50004`. Payments are found by the 15 second job without it, and capture never reads the ElectrumR server. The port 50004 line is no longer a requirement. Four live link log lines stay at the normal level (connected, lost its link, could not reach the server, could not start) and the rest are debug lines.
- `underpaymentTolerance` is deprecated. Use `paymentTolerance` instead. If both are set, `paymentTolerance` wins, and the server log says once at start that the old option is deprecated. Setting both is no longer an error.
- `overpaymentTolerance` defaults to `0.05` again.
- A payment that arrives after the price lock ran out, while the checkout is still open, is judged at the price the shopper was shown. It is no longer valued again at the current rate.
- A wallet account that was used before no longer blocks checkout. The refusal after 20 used addresses is gone, and so are the log line for each skipped address, the gap limit warning, the hourly log lines for payments being confirmed, the warning for a `watchDays` under 1 hour and the alert for an output that was unconfirmed when its address settled. When no address can be handed out, the shopper sees `The payment service is not available. Please try again shortly.` and the reason goes to the server log.
- A coin already recorded for another order is not counted, and now logs one warning.
- The admin order page shows **Review required** with a note for money that left the chain, **Paid late** with one row per late payment, and a shorter **Confirming** text. Rows for coins that arrived before the address was handed out and for coins of another order are gone.
- Alerts: `overpaid` is no longer an alert kind. An overpayment is one warning line in the server log, and the order page keeps the **Overpaid** flag. The texts of the other alerts are shorter and hold no address or satoshi count. The notification in the admin feed is gone. The log line and the `bsv.payment.attention` event stay.
- `npx bsv-payment-addresses` prints the first 10 addresses.
- `examples/checkout-page.js` reads the cart in one loop (every 3 seconds until a payment is seen, then every 5 seconds, and longer after a failed read), completes the cart once the order is placed and sends the shopper to `{STOREFRONT_URL}/order/{id}/confirmed` when `STOREFRONT_URL` is set. It shows `Pay with BSV` as its header and the CoinGecko credit.
- README rewritten to match.

## 1.0.1 (2026-12-07)

- `paymentTolerance`, in percent from 0 to 100 (default 0), replaces the fraction `underpaymentTolerance`. The old option keeps working when the new one is not set, and the server logs a deprecation warning once at start (removal in 2.0.0). Setting both is an options error.
- `overpaymentTolerance` now defaults to 0, so any excess shows the **Overpaid** flag. The option stays.
- Every settled payment is read by transaction id every 2 minutes (one batched read for all due payments) until it has 6 confirmations. If no data service finds its transaction on 3 reads in a row, at least 2 minutes apart, and at least two different services answer that they do not have it, the payment is marked invalid and the admin order widget shows it. The mark is cleared if the transaction is found again. Medusa's payment and order status are never changed. New columns on `bsv_payment_address`: run `npx medusa db:migrate`.
- Alerts for unusual payments: invalid, money for a deleted payment session, money whose order was not placed in 3 days, late or extra money on a settled or canceled address, and overpayments. Each one is an error line in the log, an event `bsv.payment.attention` and an admin feed notification, once per payment and kind. The deleted-session alert is raised when the session is deleted, not when a payment is only canceled.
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
