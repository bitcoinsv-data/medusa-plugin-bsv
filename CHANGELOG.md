# Changelog

## 2.1.1

No database migration is needed. The fixes also apply to existing checkouts and orders still waiting for a payment.

- When the countdown reaches 0, the data services are asked first, and the amount is re-quoted only when nothing was received. If a payment is detected, or all of them fail, the quote is kept. Before, a payment sent in the last seconds could be judged at the new price.
- On an underpaid order, another payment to the first address also counts, and the new address for the remainder then asks only for the amount still due. Before, that payment was listed under Multiple payments and the order stayed Awaiting. Payments already listed there are not counted after the update: check your orders marked Underpaid.
- Payments could go undetected when the server was stopped, or no data service answered, at the end of the `watchDays` window. The address is now read once more when that time is over, up to 7 days later. It is also read again when the customer returns to the checkout.
- New alert `canceled_order_paid`: a payment for a canceled order was received. Medusa records the payment on the order, and the order stays canceled.
- The alert `paid_session_deleted` now also goes out when the payment session is deleted at the moment the payment is detected.
- When an unconfirmed transaction is reverted or dropped, the customer can now pay again on the same address, and the new alert `payment_dropped` goes out. If the transaction confirms later, it counts as long as the order is still unpaid.
- A payment is flagged Invalid only when the data services answer that it did not confirm in time. Before, a confirmed payment could be flagged when they did not answer.
- New payments no longer get stuck on Awaiting when 100 earlier orders could not be placed.
- An order is now also placed when the checkout page asks for the remainder of an underpayment before Medusa has handled that payment.
- When Medusa could not place the order after the payment was captured, it canceled the payment and deleted the payment session, and the customer was asked to pay again. The plugin now refuses to cancel a captured payment, and tries to place the order again at the next run.
- A failed database call could leave a confirmed payment not captured, or captured but missing from the order. The plugin now checks that Medusa recorded the payment, and tries again at the next run when it did not.
- An alert that could not be stored is now raised again at the next run. When its notification in Medusa Admin could not be sent, it is sent again. Before, only the event was sent again.
- The alert `order_not_placed` no longer shows "[object Object]" as the reason.
- The payment session data is now stored again when it could not be stored the first time. Before, the checkout page and the order page could show an earlier status.
- When an order or a payment session could not be read, it was treated as missing. It is now read again.
- When WhatsOnChain or BananaBlocks answers with an error for an address, or does not include it, the next data service is asked. Before, the plugin treated this as no payment.
- Incorrect rounding of partial payments could make the captured amount one cent off, and Medusa refuses a capture above the order total. The exact total is now captured.
- An address with a settled underpayment is read as often as an unpaid one.
- When the example page cannot load the cart at the start, it now tries again every 2 seconds. When the countdown reaches 0, it calls the re-quote route every 15 seconds until the amount is refreshed or a payment is detected. When a transaction was reverted or dropped, it shows the payment screen again with a notice. It shows a new amount at the next read of the cart, and no longer shows the address of a payment session that was deleted or canceled.

If your storefront has its own copy of the example page, copy these changes from `examples/checkout-page.js`: updating the plugin does not change your storefront.

## 2.1.0

No database migration is needed.

- `confirmations: 0` now works as `1`. Existing configs keep working; a payment waiting when you update is captured after 1 confirmation. This reverses the 2.0.0 rule that a payment was captured as soon as it was seen.
- A payment is captured on the answer of one chain service. The next service in `chainProviders` is asked only when one fails; a service that lists the payment with another amount holds the capture. `chainProviders` can have a single entry. The rule that two services must agree is gone.
- `watchDays` runs from 1 minute to 14 days (default 7). A stored value outside that range works as the nearest one. An address with a payment being confirmed is read until it settles, whatever `watchDays` says. An unpaid address is read at every run until it is 3 days old, then once an hour, and at every run again in the last hour of its window. A settled or canceled address is read once an hour. This replaces the 10-minute pace and the 60-second grace after the quote.
- New option `monitoringExpiration` (minutes, default 1440, from 10 to 34560). A full payment made before the quote ran out and not confirmed this long after the quote ran out is flagged Invalid on the order page in place of Confirming and raises the alert `failed_to_confirm`. If it confirms later, it is captured. The order page shows the Monitoring Date of each address; it follows the current option, so a change applies to open addresses too. A value outside the range works as the nearest one.
- A captured payment is no longer read by transaction id: reading stops at settlement. The 6-confirmation watch, the rule that marked a payment invalid when no service found its transaction on 3 reads, the alert `invalid` and the Review required badge are gone. The `invalid` field of the session data is no longer set: it stays, always `false`, and will be removed in a later major version. The database columns of the watch stay, unused, so no migration is needed.
- A payment is paid only when the satoshis of its last address reach the quote less `paymentTolerance`. A shortfall worth less than the currency's smallest unit no longer counts as paid: it gets a remainder address. The remainder is worked out exactly and rounded up in satoshis, at least 1 satoshi. Its fiat amount is kept as a plain decimal, not rounded to the currency, and the order page and the example page show it with the decimals it needs: a remainder of 0.004 USD shows as $0.004 on the order page and 0.004 USD on the example page, never 0.00.
- Any payment seen on the first address places the order with payment status Awaiting.
- A payment is credited to the payment session its address was handed out for, also when other sessions carry the address.
- After an `xpub` change, addresses handed out under the earlier key are still read by the provider that handed them out, and their payments placed as orders. They are read only on their own network: after you switch from a `tpub` to a live `xpub`, test checkouts still open are no longer read.
- BSV providers are also found when `resolve` is a local path or a module. The log says when an enabled pp_bsv provider has no options or the plugin is not configured. A provider you took out of `medusa-config.ts`, which Medusa keeps as disabled, is not reported.
- Late money on a canceled address shows Paid late, and raises the alert, only when everything the address received reaches the amount, otherwise Paid partial. Extra money on a settled address, or on a canceled address that was already paid in full, shows under Multiple payments and raises no alert. This replaces the 2.0.0 Paid late row for every late payment.
- Alerts also appear in the notifications of Medusa Admin; this brings back the admin feed notification removed in 2.0.0. `order_not_placed` is raised at the first failure, not after 3 days.
- An alert that could not be sent is sent again (10 s, 1 min, then every 10 min, up to 8 times). The event can fire more than once for one payment.
- New Admin page BSV payments with search, a status filter and an Unusual filter. It shows the same statuses and badges as the order page: a payment flagged Invalid is listed under Unusual, and Underpaid goes away once the customer paid the rest. The order page lists every payment, also those set aside at settlement.
- A BananaBlocks price in another currency is refused.
- Every unusable price answer is logged with its source and reason.
- A price source that fails is skipped for a while that doubles after each failure in a row, up to 5 minutes. The first failure after a success skips it 10 seconds, however long ago that success was.
- `limits` set on a service in `chainProviders` also apply to its price reads. A `limits` key on a `priceProviders` entry, which was never an option, still has no effect; one warning at start now says so: "Option `limits` has no effect in priceProviders in BSV plugin. Set `limits` on the service's chainProviders entry."
- The log names the network at start, and Admin shows a TN badge on test payments. A key that cannot be read has no network: `bsv-doctor` shows `network: FAILED` for it, not Mainnet, and the payment check skips that provider with one log line and goes on with the others.
- The live link log lines now read `Connected to WebSocket of ElectrumR (...)`, `Disconnected from WebSocket of ElectrumR (...)` and `Error while connecting to WebSocket of ElectrumR (...): ...`.
- New setup check: `bsv-doctor`.
- Any key that cannot be read gives `Invalid wallet format: {reason}`. `electrum` options errors say "must be a string" and "must be a positive integer". A payment with no session id gives "BSV requires a Medusa payment session ID."
- The `dependencies` line is no longer needed in `medusa-config.ts`.
- Session data has `seen_satoshis`; the example page shows a short payment at once.
- The example page never says Transaction confirmed before a block.
- The example page has an ADDRESS / WITH AMOUNT switch for the QR code. The QR code links to the payment link in both modes.
- The example page has no refresh icon: the amount is re-quoted once when the countdown reaches 0, and a failed re-quote reloads the page. It reads the cart every 2 seconds until a payment is seen, then every 30 seconds, also after a failed read. The CoinGecko credit also shows on the receipt.
- README gives the storefront `paymentInfoMap` entry.
- A checkout in a currency no price source quotes now gets "The price feeds do not quote {currency}, so BSV cannot price an amount in it. Supported currencies: ..."
- A checkout with a total of 0 now gets "Payment amount must be greater than 0, got {amount} {currency}".
- A missing `xpub` now stops the start with "An xpub is required in the BSV provider's options".
- README and the example scripts have new text for the setup steps, the gap limit and `paymentTolerance`.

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
