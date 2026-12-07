# @bitcoinsv-data/medusa-plugin-bsv

Accept Bitcoin SV (BSV) in [Medusa](https://medusajs.com) v2, straight to your own wallet. Each checkout gets its own address, derived from your wallet account's extended public key (xpub), and your own server reads the chain to see the payment. No private key is needed.

We hold no funds, so refunds are manual. See [Refunds](#refunds).

## Requirements

- Medusa `2.23.1` or a later 2.x version, on Node.js `22.22.0` or later
- The extended public key of one wallet account that only this store uses
- Medusa's PostgreSQL database
- Medusa running its scheduled jobs: `workerMode` `shared` (the default) or `worker`
- Outbound HTTPS from your server to the data services below
- For live payment detection, outbound `wss://` to the ElectrumR server (port 50004 by default)

No public URL is needed. Nothing calls your server: it asks the data services about its own addresses.

## Install

```bash
npm install @bitcoinsv-data/medusa-plugin-bsv
```

## Configure

### 1. Register the plugin and the provider

```ts
// medusa-config.ts
import { ContainerRegistrationKeys, defineConfig } from "@medusajs/framework/utils"

module.exports = defineConfig({
  // projectConfig and your other settings stay as they are
  plugins: [
    { resolve: "@bitcoinsv-data/medusa-plugin-bsv", options: {} },
  ],
  modules: [
    {
      resolve: "@medusajs/medusa/payment",
      dependencies: [ContainerRegistrationKeys.PG_CONNECTION],
      options: {
        providers: [
          {
            resolve: "@bitcoinsv-data/medusa-plugin-bsv/providers/bsv",
            id: "bsv",
            options: {
              xpub: process.env.BSV_XPUB,
              confirmations: 2,
            },
          },
        ],
      },
    },
  ],
})
```

Both entries are required. Without the `plugins` entry the check job, the store route and the database tables are not loaded, and no payment completes. The `dependencies` line hands Medusa's database connection to the payment provider, which keeps its address counter and payment records in the same database. After adding them, run the migrations:

```bash
npx medusa db:migrate
```

### 2. Check your addresses

Before going live, compare the first addresses we derive with the first receive addresses your wallet shows for the same account:

```bash
BSV_XPUB=xpub... npx bsv-payment-addresses
# 0/0  1...
# 0/1  1...
```

The key is never printed. If the addresses differ, the key is from another account or another derivation path. Do not go live until they match.

Use an account that only this store uses. Every checkout takes the next address of the account, and we skip any address that already has transactions in its history. Wallets stop scanning after 20 unused addresses in a row, so if shoppers abandon many checkouts, raise your wallet's gap limit or rescan the account. We write a warning to the log when that point is reached.

### 3. Enable the provider in a region

In the Medusa admin, under **Settings > Regions**, add **Bsv (BSV)** (`pp_bsv_bsv`) to the region. Or run the script we ship, which does the same for every region:

```bash
npx medusa exec "$(node -p "require.resolve('@bitcoinsv-data/medusa-plugin-bsv/scripts/enable-bsv')")"
```

Run it from your Medusa backend folder. The path is looked up with Node, so it works when the packages sit in a parent folder, as they do in the standard starter.

Prices come from the data services in the currency of the region: USD, EUR, GBP, CAD, AUD, JPY and CNY with the default settings. A payment session in another currency is refused with a message naming it.

## Options

**Required**

- `xpub`: the extended public key of a wallet account (depth 3, `m/purpose'/coin_type'/account'`). Keys of other depths, private keys and test network keys are refused. It stays on your server: it is not stored in a payment session and not logged.

**Optional**

- `confirmations` (`1` or `2`, default `2`): block confirmations needed before an order is paid. `1` takes about 10 minutes, `2` about 20 minutes. A payment is never taken before it is in a block: an unconfirmed payment can still be dropped or double-spent, so `0` is not accepted.
- `priceLockSeconds` (default `600`): how long the BSV quote stays valid, from 300 to 1800.
- `paymentTolerance` (percent from `0` to `100`, default `0`): how much of the order may be missing and still count as paid. `1` allows a 1 % shortfall. It has the same meaning as the `paymentTolerance` setting of BTCPay Server.
- `underpaymentTolerance` (deprecated, a fraction, default `0`): the old form of `paymentTolerance`, where `0.01` is 1 %. It keeps working when `paymentTolerance` is not set, and the server log says once at start that it will be removed in 2.0.0, with the share of an order your value lets go unpaid. Setting both is an error.
- `overpaymentTolerance` (a fraction, default `0`): how much excess is allowed before the order is flagged as overpaid. With `0`, any excess shows the **Overpaid** flag, as BTCPay Server does ("Paid over"). Set it, for example to `0.01`, to ignore a small excess.
- `chainProviders` (default `["whatsonchain", "bananablocks", "bitails"]`): the data services that read the chain, in the order they are tried. The list needs at least two different services, because capture needs two. An entry can be a name, or an object with `name` and, for a paid plan, `apiKey` and `limits` (`perSecond`, `perMinute`, `perDay`). `baseUrl` points a service at another address, for testing.
- `electrum` (default `{ servers: ["wss://sv2.satoshi.io:50004"], maxSubscriptions: 1000 }`): an ElectrumR server that we keep one live line to, so orders appear in seconds (see [Live payment detection](#live-payment-detection)). In the process that holds the live line, while its link is up, we also read it when we check a payment before capture. There it can be one of the two services that must agree. In other processes, or while the link is down, two of the services in `chainProviders` decide. `false` turns the live line off and removes ElectrumR from the capture check: the services in `chainProviders` then do everything. Only `wss://` addresses are accepted, and `ws://` only for localhost, for testing. List more than one address in `servers` to have a second one tried when the first cannot be reached. `maxSubscriptions` is the most addresses we follow at once over the live line.
- `priceProviders` (default `["bananablocks", "whatsonchain"]`): where prices come from, in the order they are tried.
- `watchDays` (default `7`): how long an address with nothing in progress keeps being checked, at a slow pace, so a late payment is still recorded.

## Data services

We read public chain data through three services and fall back from one to the next. An ElectrumR server gives us the live line. Over that line, and only in the process that holds it, we also read a payment it just announced and the payments we check before capture. We keep inside each service's documented free limits across all processes of your shop, and we honor their rate limit answers.

| Service | Used for | Free limit |
|---|---|---|
| WhatsOnChain | address history, transactions, chain tip, USD price | 1 request a second |
| BananaBlocks | the same reads, prices in 7 currencies | 240 requests a minute |
| Bitails | address outputs and history, transactions for the capture check, chain tip | 10 requests a second, 1,000 a day |
| ElectrumR | the live line, a payment it just announced, transactions for the capture check | a session is refused at a cost of 10,000, which goes down by 1 a second; see below |

Open checkouts and payments waiting for confirmations are read every 15 seconds. Other addresses are read every 10 minutes until `watchDays` runs out. Each request asks about at most 20 addresses. If one service is down or refuses a request, the next one answers.

ElectrumR traffic: reads for payments and for the capture check are capped at 40 a minute. The live line also subscribes once to each followed address (up to `maxSubscriptions`) each time it connects, in batches of 50, and pings once a minute. If the server says the allowance is used up, both the reads and the line's subscriptions pause for a minute. The pings go on, so the session stays open.

WhatsOnChain asks free users to show its "Powered by WhatsOnChain" logo. We add the text "Powered by WhatsOnChain" to the `credits` field of the payment session whenever a WhatsOnChain entry in `chainProviders` or `priceProviders` has no key (both lists include it by default), and the example checkout page prints it. Please show it on your checkout.

If you have your own key for a service, set it in `chainProviders` next to at least one other service, for example `[{ name: "whatsonchain", apiKey: process.env.WOC_KEY, limits: { perSecond: 5 } }, "bananablocks", "bitails"]`. WhatsOnChain is also a default price source, so give it the same key in `priceProviders` too. Once every WhatsOnChain entry has a key, the credit is left out.

## Live payment detection

The job that reads the chain runs every 15 seconds, and it is the safety net for everything else. On top of it we keep one live line to an ElectrumR server (`wss://sv2.satoshi.io:50004` by default). The line says "this address just changed" when a payment reaches the mempool and again when it is mined. It also says when a new block arrives. A shopper's order then appears within seconds of the payment instead of at the next 15 second check, and capture follows a new block within seconds.

How it works:

- The line never decides anything. A notice only moves that address to the front of the queue. About a second later we read the address ourselves, first from the same server, then from the other data services. The same ledger rules apply as for any other read: your exact script, one output pays one order, the quote, the late payments. Capture always needs two different data services to agree.
- One line per shop, whatever the number of processes. Whichever process runs the job first takes a lease in the database and opens the connection. It renews the lease every 20 seconds, and if that process stops, another one takes the line over within about 80 seconds. Meanwhile the 15 second job finds every payment as it does without the line.
- It follows the addresses a payment can still arrive on: the open checkouts and the payments in progress, at most `maxSubscriptions` (1,000 by default). After a lost connection it reconnects by itself (waiting 1 second, then longer, up to 1 minute) and compares each address with what it knew, so a payment that came while it was away is found at once. A silent connection is noticed by a ping every minute.
- If the server is down, refuses us or drops an address, nothing is lost: the 15 second job covers it. A lost link is logged once, and a refusal once a minute while it lasts.

What you need to know:

- **Outbound connection.** The process that holds the line keeps one outbound `wss://` connection to `sv2.satoshi.io` on port 50004. If your server has a firewall for outgoing traffic, allow it, or set `electrum: false`.
- **What the server sees.** The ElectrumR server sees the script hashes of the addresses of your open checkouts and payments in progress, the transaction ids of the payments we ask it about, the plugin's name and version (sent when the line connects, as Electrum clients do), and the IP address of your server. This is the same kind of information WhatsOnChain and the other services already see when we read an address. No account, key or password is sent, and the account's extended public key is never sent.
- **Worker or shared mode.** The line runs inside the scheduled job, so it needs a Medusa process that runs jobs (`workerMode` `shared` or `worker`, not `server`).
- **Turn it off** with `electrum: false`. Detection then relies on the 15 second job alone.

To check that the line works, look in the server log for `Live payment detection is connected to wss://...` after the first job run. In the database, the row `lease:listen:bsv_<provider id>` in `bsv_payment_window` shows a lease that runs out about a minute ahead and moves forward every 20 seconds while a process holds the line.

## Orders

- A transaction is seen that pays the quoted amount (within your `paymentTolerance`): the order is placed with payment status **Awaiting**. A few satoshis sent to an address do not place an order.
- It reaches `confirmations` and covers the amount: **Captured**. Only fulfill captured orders. We capture only when two different data services agree. Each one, read fresh, must list the payment with your address and the same amount, put it in the same block, and count at least `confirmations` on its own. The services are asked in your `chainProviders` order. In the process that holds the live line, while its link is up, ElectrumR is asked first. A single service is never enough.
- **Only one data service answers:** the order is placed as usual and stays **Awaiting**. We keep checking every run, and capture as soon as a second service confirms. The server log has one line per payment per hour that says it is waiting for a second data service.
- **Two services disagree** (for example on the block): nothing is captured until they agree. If the chain reorganizes before capture, we follow the block the services agree on and wait for the confirmations on it.
- **Underpaid:** once the payment confirms, the order is placed if it was not yet and stays **Awaiting**. The remainder is quoted on a new address at the current rate. A shortfall that rounds to nothing in the order currency counts as paid.
- **Extra output that never confirms:** an address settles once its confirmed outputs cover the quote. Any other output on it is recorded as late for you to reconcile. This includes a payment that was seen in a block and that the data services no longer list, for example after a reorganization: when a later payment that two services confirm covers the quote, the order is captured on it. Until then the order stays **Awaiting**, and the server log says once an hour that the data services no longer list that transaction.
- **Overpaid:** the order is captured, and the admin order page shows the amount received with an **Overpaid** flag. Any excess is flagged unless you set `overpaymentTolerance`. Refund the difference from your wallet.
- **Paid after the quote ended:** the amount is valued again at the current rate before it is judged, so it counts as paid, underpaid or overpaid by that rate.
- **Paid to an address after it settled or was canceled:** the payment is recorded and shown on the order page for you to reconcile by hand. It is never counted twice.
- **Never confirms:** the order stays **Awaiting**. Cancel it in the admin.

## After capture

Every settled payment is read again by transaction id, every 2 minutes (all due payments in one batched read), until each of its transactions has 6 confirmations. The watch runs inside the `watchDays` window, so keep `watchDays` at one day or more (BitPay credits a merchant after six confirmations whatever the speed setting). Then it is left alone.

If the transaction cannot be found, in a block or in the mempool, on 3 reads in a row at least 2 minutes apart, and at least two different data services answered that they do not have it (a busy, rate-limited or unreadable answer does not count), the payment is marked **Invalid** on the admin order page and you are alerted (BTCPay Server has the same Invalid state: verify the payment independently before changing the order or refunding it). If the transaction is found again later, the mark is cleared and the log says so. We never change the order or the payment status ourselves: you decide.

## Alerts

You are told about every payment that needs a look, once per payment and kind:

| Kind | When |
|---|---|
| `invalid` | A captured payment's transaction is no longer on the chain. |
| `paid_session_deleted` | Money was received for a cart whose payment session was deleted (not when Medusa only cancels a payment, which it also does when an authorization fails and then retries). |
| `order_not_placed` | Money is in but Medusa did not place the order within 3 days. |
| `late_payment` | Money arrived on an address that was already settled or canceled, or an output that was not confirmed when the address settled. |
| `overpaid` | More than the order total was paid (see `overpaymentTolerance`). |

Each alert is a line in the server log (error level), an event `bsv.payment.attention` on Medusa's event bus with `{ provider_id, kind, address, satoshis, txid, cart_id, order_id }` (`cart_id` and `order_id` are `null` when they cannot be found), and a notification in the admin feed when the Notification Module and a provider for the `feed` channel are set up. Without the Notification Module the log line and the event still go out. The event and the notification go out once a scheduled job, route or subscriber of the plugin has run in the process, which happens within seconds of the start; before that only the log line is written, and the alert is raised in full the next time that payment comes up. Subscribe to the event to send yourself an email or a message.

Each output pays one order only. We record every output we count in a ledger, and an output can belong to one address only, whatever a shopper sends. The address index is a counter in your database that only goes up, so no two checkouts share an address.

## Storefront

There is no hosted payment page. Your storefront renders the payment from the session's `data`. [`examples/checkout-page.js`](https://github.com/bitcoinsv-data/medusa-plugin-bsv/blob/main/examples/checkout-page.js) is a complete payment screen in plain JavaScript that you can port.

Key `data` fields: `address`, `amount_bsv` (8 decimals), `expected_satoshis`, `expected_fiat`, `fiat_amount` (order total), `currency_code`, `paid_fiat`, `paid_satoshis`, `bsv_price`, `price_locked_until` (Unix ms), `payment_uri`, `payment_status` (`0` none, `1` in progress, `2` settled), `confirmations`, `required_confirmations`, `txid`, `underpaid`, `overpaid`, `payments` (all addresses for the session), `late_outputs`, `rejected_outputs` and `credits`.

The page should:

1. Show a QR code for `payment_uri`, which has the form `bitcoin:ADDRESS?sv&amount=AMOUNT`, and show the plain address and the amount, each with a copy button. Count down to `price_locked_until`.
2. When the quote expires, or after an underpayment confirms, call the re-quote route below. Do not create a new payment session.
3. Poll the cart every 2 seconds and render from the session data: `payment_status` `1` shows the receipt screen, `completed_at` shows the order. The server places the order, so don't complete the cart from the storefront.
4. Show every text in `credits` near the payment details.

### Re-quoting

```
POST /store/bsv/payment-sessions/{payment_session_id}
x-publishable-api-key: pk_...
```

This refreshes the amount once the price lock has expired. If the session has a settled underpayment, it returns a new `address` for the remainder. The request body is ignored.

## Refunds

BSV payments are irreversible, and refunds cannot go through the provider. **Refund in the Medusa admin throws an error.** Send refunds from your wallet and record them outside Medusa.

## Testing

From a clone of this repository:

```bash
npm ci
npm test
```

`npm test` runs the unit tests. They use public BIP32 test vectors and local copies of the documented service answers, and need no network. Tests that need a database run only when `BSV_TEST_DATABASE_URL` points to a PostgreSQL database. Without it they are skipped.

Before going live, make a small payment from your own wallet and watch it through to **Captured**.

To try the checkout without a storefront, also from a clone of this repository:

```bash
export MEDUSA_URL=http://localhost:9000 ADMIN_EMAIL=... ADMIN_PASSWORD=...
node examples/create-cart.js
node examples/checkout-page.js <cart_id>   # http://localhost:8000, must be in storeCors
```

Both scripts sign in as an admin only to read a publishable key.

## License

MIT. Parts of the code come from the Blockonomics Medusa plugin, OpenReceive and Medusa, all MIT. Their copyright notices are in [LICENSE](LICENSE).
