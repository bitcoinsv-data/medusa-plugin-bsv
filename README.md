# @bitcoinsv-data/medusa-plugin-bsv

Accept Bitcoin SV (BSV) in [Medusa](https://medusajs.com) v2. Payments go straight to your own wallet: each checkout gets a fresh address, derived from your wallet account's extended public key (xpub), and your own server reads the chain to see the payment. No private key is needed.

We never hold funds, so refunds are manual. See [Refunds](#refunds).

## Requirements

- Medusa `2.23.1` or a later 2.x version, on Node.js `22.22.0` or later
- The extended public key of one wallet account that only this store uses
- Medusa's PostgreSQL database
- Medusa running its scheduled jobs: `workerMode` `shared` (the default) or `worker`
- Outbound HTTPS from your server to the data services below

## Install

```bash
npm install @bitcoinsv-data/medusa-plugin-bsv
```

## Configure

### 1. Register the plugin and the provider

```ts
// medusa-config.ts
import { defineConfig } from "@medusajs/framework/utils"

module.exports = defineConfig({
  // projectConfig and your other settings stay as they are
  plugins: [
    { resolve: "@bitcoinsv-data/medusa-plugin-bsv", options: {} },
  ],
  modules: [
    {
      resolve: "@medusajs/medusa/payment",
      options: {
        providers: [
          {
            resolve: "@bitcoinsv-data/medusa-plugin-bsv/providers/bsv",
            id: "bsv",
            options: {
              xpub: process.env.BSV_XPUB,
            },
          },
        ],
      },
    },
  ],
})
```

Both entries are required. Without the `plugins` entry the check job, the store route and the database tables are not loaded, and no payment completes. After adding them, run the migrations:

```bash
npx medusa db:migrate
```

Put your wallet account's public key in `.env` as `BSV_XPUB`. A test network key (`tpub...`) runs the shop in test mode. A live key (`xpub...`) runs it live.

If you change `xpub`, checkouts already open keep their addresses, and payments to them are still read and placed as orders by a provider on the same network: after you switch from a `tpub` to a live `xpub`, test checkouts still open are no longer read. New checkouts get addresses of the new key, starting from its first address.

### 2. Check your addresses

Optional. Print the first 10 receive addresses we derive from your key and compare them with the ones your wallet shows for the same account:

```bash
BSV_XPUB=xpub... npx bsv-payment-addresses
# Please check that your wallet is generating the same addresses as below.
# 0/0  1...
# ...
# 0/9  1...
# If they don't, you may have set up your derivation scheme incorrectly.
```

The key is never printed.

Use an account that only this store uses. Every checkout takes the next address of the account, and we skip any address that already has transactions in its history. After 20 consecutive unpaid checkouts, your wallet stops fetching the transactions. If shoppers abandon many checkouts, increase the gap limit in your wallet.

### 3. Enable the provider in a region

In the Medusa admin, under **Settings > Regions**, add **Bsv (BSV)** (`pp_bsv_bsv`) to the region. Or run, in the Medusa server's project:

```bash
npx medusa exec "$(node -p "require.resolve('@bitcoinsv-data/medusa-plugin-bsv/scripts/enable-bsv')")"
```

It adds the provider to every region and says which ones it changed. The path is looked up with Node, so it works when the packages sit in a parent folder, as they do in the standard starter.

### 4. Check the setup

```bash
npx medusa exec "$(node -p "require.resolve('@bitcoinsv-data/medusa-plugin-bsv/scripts/bsv-doctor')")"
```

It prints each check and never the value of a key. It exits nonzero when a check fails.

Prices come from CoinGecko, then BananaBlocks, in the currency of the region. A payment session in a currency no price source quotes is refused with a message naming it.

## Options

**Required**

- `xpub`: the extended public key of a wallet account, at any depth. `tpub...` (test) or `xpub...` (live); the key decides test or live. Private keys are refused, and a key that cannot be read gives "Invalid wallet format: {reason}". It stays on your server: it is not stored in a payment session and not logged.

**Optional**

- `confirmations` (default `2`): confirmations needed before an order is paid. `1` takes about 10 min, `2` about 20 min. A setting of `0` works as `1`.
- `priceLockSeconds` (default `600`): how long the BSV quote stays valid, from 300 to 1800.
- `paymentTolerance` (percent from `0` to `100`, default `0`): how much of a shortfall still counts as paid. `1` = 1%.
- `underpaymentTolerance` (a fraction): deprecated. Please use `paymentTolerance` instead.
- `overpaymentTolerance` (a fraction, default `0.05`): how much excess is allowed before the order is flagged as overpaid.
- `chainProviders` (default `["whatsonchain", "bananablocks", "bitails"]`): the data services that read the chain, in the order they are tried. An entry can be a name, or an object with `name` and, for a paid plan, `apiKey` and `limits` (`perSecond`, `perMinute`, `perDay`). These limits also apply to the service's price reads. `baseUrl` points a service at another address. Only change it for testing.
- `electrum` (optional, default off): a live link to an ElectrumR server, so orders appear within seconds. `electrum: {}` turns it on with `wss://sv2.satoshi.io:50004`; it needs outbound `wss://` on port 50004. If you omit it, payments are found by the 15 second job. `servers` and `maxSubscriptions` can also be set. With a `tpub`, name a test network server in `servers`, because the default one is live.
- `priceProviders` (default `["coingecko", "bananablocks"]`): where prices come from, in the order they are tried. `coingecko`, `bananablocks` and `whatsonchain` are known. An entry can also be an object with `name` and `apiKey`. Limits are set on the service's `chainProviders` entry; a `limits` key here has no effect, and a warning at start says so.
- `watchDays` (days, default `7`, from 1 minute (`1/1440`) to `14`): how long an address keeps being read after its quote ran out, it settled or it was canceled, so a late payment is still recorded. After that no further payment will be accepted: money sent to the address later is not recorded and shows only in your wallet. An address with a payment being confirmed is always read. A value outside this range works as the nearest one.
- `monitoringExpiration` (minutes, default `1440`, from `10` to `34560`): payment invalid if transactions fail to confirm this many minutes after the quote ran out. For a full payment sent before the quote ran out, the order page then shows **Invalid** and the `failed_to_confirm` alert goes out. The order stays **Awaiting**; if the payment confirms later, it is captured. The order page shows this date as **Monitoring Date**. A value outside this range works as the nearest one.

## Data services

Payments are read from WhatsOnChain (`api.whatsonchain.com`), BananaBlocks (`bananablocks.com`) and Bitails (`api.bitails.io`). Prices come from CoinGecko (`api.coingecko.com`), then BananaBlocks, which is asked only when CoinGecko fails or times out. Your server needs outbound HTTPS to these hosts.

For a paid plan, give an object in `chainProviders` with `name`, `apiKey` and `limits`.

Nothing about the buyer is sent. The data services, and the ElectrumR server when it is on, see only the payment addresses and transactions we ask about, and your server's IP address.

## Background work

The `plugins` entry adds a scheduled job, `bsv-check-payments`, which Medusa runs every 15 seconds. It reads open checkouts and payments being confirmed at every run. An unpaid address is read at every run until it is 3 days old, then once an hour, and at every run again in the last hour of its window. An address with a settled underpayment is read like an unpaid one. An address paid in full, or canceled, is read once an hour. Each is read for `watchDays` (7 days by default) after the quote ran out, the address settled or it was canceled, and once more when that time is over, so a late payment is still recorded.

When `electrum` is on, look in the server log for `Connected to WebSocket of ElectrumR (wss://...)` after the first job run.

## Orders

- A transaction is seen: the order is placed with payment status **Awaiting**.
- It reaches `confirmations` and covers the amount: **Captured**. Only fulfill captured orders.
- **Underpaid:** the order stays **Awaiting**. Once the part payment confirms, the remainder is quoted on a new address. Another payment to the first address also counts, and the new address then asks only for the amount still due.
- **Overpaid:** the order is captured, the admin order page shows the amount received with an **Overpaid** flag, and a warning goes to the server log. The flag also shows when the remainder is paid on the first address and then again on the new one. Refund the difference from your wallet.
- **The quote ran out and nothing was received:** the storefront re-quotes on the same address. The data services are asked first: if a payment is detected, or all of them fail, the quote is kept.
- **Paid after the quote ran out, checkout still open:** the payment is judged at the price the shopper was shown, as paid, underpaid or overpaid.
- **Paid to an address after it was canceled:** the payment is recorded and never counted. The order page shows **Paid late** when everything the address received reaches the amount and **Paid partial** when it does not. **Paid to a settled address when the order is already paid, or to a canceled address that was already paid in full:** the payment is recorded, never counted, and listed under **Multiple payments**.
- **A coin already recorded for another order:** not counted. One warning goes to the server log.
- **Never confirms:** the order stays **Awaiting**. When the full amount was sent before the quote ran out, the order page shows **Invalid** after `monitoringExpiration` and an alert goes out. Cancel it in the admin.
- **An unconfirmed transaction is reverted or dropped, for example after a double spend:** the order stays **Awaiting** and an alert goes out. The customer can pay again on the same address. If the transaction confirms later, it counts as long as the order is still unpaid.
- **Payment received for a canceled order:** an alert goes out when the payment confirms. Medusa records the payment on the order, and the order stays canceled. Refund the customer from your wallet, or fulfill the order another way.
- **The shopper closes the page after paying:** the job places the order.
- **Medusa will not place the order:** an alert goes out at the first failure, and the order is tried again at every run for 2 hours, then every hour, for 3 days.

## Alerts

These go to the server log, to the notifications of Medusa Admin and to the event `bsv.payment.attention` on Medusa's event bus. The event can fire more than once for one payment: for example, again when it is sent again after a failure. `kind`, `address` and `txid` are the same each time. Admin notifications use Medusa's Notification Module with a provider for the `feed` channel, which `defineConfig` adds by default.

| Kind | When | Admin shows |
|---|---|---|
| `paid_session_deleted` | Money was received for a cart whose payment session was deleted. | "Pending order" in BSV payments |
| `order_not_placed` | Money is in but Medusa did not place the order. | "Pending order" in BSV payments |
| `late_payment` | Full payment arrived on an address after it was canceled. | **Paid late** |
| `failed_to_confirm` | A fully paid payment session did not meet its settlement conditions within the configured monitoring period (`monitoringExpiration`). | **Invalid** |
| `payment_dropped` | An unconfirmed transaction was reverted or dropped. The order remains unpaid. | Only the notification |
| `canceled_order_paid` | A payment for a canceled order was received. The money is in your wallet. | Only the notification |

The event data is `{ provider_id, kind, address, satoshis, txid, cart_id, order_id, message }`. `cart_id` and `order_id` are `null` when they cannot be found. `message` is the text of the log line.

## Storefront

In the [Next.js starter](https://github.com/medusajs/nextjs-starter-medusa), name the method in `src/lib/constants.tsx`:

```tsx
export const paymentInfoMap = {
  // ...the existing providers
  pp_bsv_bsv: { title: "Bitcoin SV (BSV)", icon: <CreditCard /> },
}
```

There is no hosted payment page. Your storefront renders the payment from the session's `data`. [`examples/checkout-page.js`](https://github.com/bitcoinsv-data/medusa-plugin-bsv/blob/main/examples/checkout-page.js) is a complete payment screen in plain JavaScript that you can port. It takes one optional setting, `STOREFRONT_URL`, which sends the shopper to `{STOREFRONT_URL}/order/{id}/confirmed` once the order is placed.

Key `data` fields: `address`, `amount_bsv` (8 decimals), `expected_satoshis`, `expected_fiat`, `fiat_amount` (order total), `currency_code`, `paid_fiat`, `paid_satoshis`, `bsv_price`, `price_locked_until` (Unix ms), `payment_uri`, `payment_status` (`0` none, `1` in progress, `2` settled), `confirmations`, `required_confirmations`, `seen_satoshis`, `txid`, `underpaid`, `overpaid`, `payments` (all addresses for the session) and `credits`. `expected_fiat` of a remainder address is not rounded to the currency: show it with the decimals it needs (0.004, not 0.00). `invalid` is deprecated: it is always `false` and will be removed in a later major version.

The page should:

1. Show a QR code for `payment_uri`, which has the form `bitcoin:ADDRESS?sv&amount=AMOUNT`, with a switch to a QR of the plain address (ADDRESS / WITH AMOUNT), and show the plain address and the amount, each with a copy button. Count down to `price_locked_until`.
2. When the quote expires, or after an underpayment confirms, call the re-quote route below. If `price_locked_until` is still in the past after that, the quote was kept: call the route again every 15 seconds. Do not create a new payment session.
3. Read the cart every 2 seconds until a payment is seen, then every 30 seconds, and render from the session data: `payment_status` `1` shows the receipt screen. If it goes back to `0` on the same address, the transaction was reverted or dropped: show the payment screen again. If the address or the amount changes, show the new one. If the cart has no BSV payment session any more, or `canceled_at` is set, stop showing the address. The plugin places the order. Once `completed_at` is set, `payment_status` is not `0` and the session is not `underpaid`, complete the cart (`POST /store/carts/{id}/complete`), which returns that order, and send the customer to your order confirmation page. If the customer closes the page after paying, the plugin places the order anyway.
4. Show every text in `credits` near the payment details. It holds "Powered by CoinGecko" when CoinGecko gave the price, which its terms ask to be shown.

### Re-quoting

```
POST /store/bsv/payment-sessions/{payment_session_id}
x-publishable-api-key: pk_...
```

This refreshes the amount once the price lock has expired and the data services answer that nothing was received. Otherwise the quote is kept. If the session has a settled underpayment, it returns a new `address` for the remainder. The request body is ignored.

## Refunds

BSV payments are irreversible, and refunds cannot go through the provider. **Refund in the Medusa admin throws an error.** Send refunds from your wallet and record them outside Medusa.

## Testing

1. Set `xpub` to the `tpub` of a testnet wallet account.
2. Check out with BSV.
3. Pay from a testnet wallet.

A testnet compatible wallet must be used to make test payments. To go live, switch to the mainnet `xpub`. Test checkouts still open are then no longer read. Prices still come from the live price sources. In test mode the data services are read at their test network endpoints.

From a clone of this repository, to run the unit tests:

```bash
npm ci
npm test
```

`npm test` runs the unit tests. They use public BIP32 test vectors and local copies of the documented service answers, and need no network. Tests that need a database run only when `BSV_TEST_DATABASE_URL` points to a PostgreSQL database. Without it they are skipped.

To test without a storefront, also from a clone of this repository:

```bash
export MEDUSA_URL=http://localhost:9000 ADMIN_EMAIL=... ADMIN_PASSWORD=...
node examples/create-cart.js
node examples/checkout-page.js <cart_id>   # http://localhost:8000, must be in storeCors
```

Both scripts sign in as an admin only to read a publishable key.

## License

MIT. See [LICENSE](LICENSE) for details.
