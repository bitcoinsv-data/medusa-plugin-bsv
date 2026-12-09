# @bitcoinsv-data/medusa-plugin-bsv

Accept Bitcoin SV (BSV) in [Medusa](https://medusajs.com) v2, straight to your own wallet. Each checkout gets its own address, derived from your wallet account's extended public key (xpub), and your own server reads the chain to see the payment. No private key is needed.

We hold no funds, so refunds are manual. See [Refunds](#refunds).

## Requirements

- Medusa `2.23.1` or a later 2.x version, on Node.js `22.22.0` or later
- The extended public key of one wallet account that only this store uses
- Medusa's PostgreSQL database
- Medusa running its scheduled jobs: `workerMode` `shared` (the default) or `worker`
- Outbound HTTPS from your server to the data services below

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

Put your wallet account's public key in `.env` as `BSV_XPUB`. A test network key (`tpub...`) runs the shop in test mode. A live key (`xpub...`) runs it live.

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

Use an account that only this store uses. Every checkout takes the next address of the account, and we skip any address that already has transactions in its history. Wallets stop scanning after 20 unused addresses in a row, so if shoppers abandon many checkouts, raise your wallet's gap limit or rescan the account.

### 3. Enable the provider in a region

In the Medusa admin, under **Settings > Regions**, add **Bsv (BSV)** (`pp_bsv_bsv`) to the region. Or run the script we ship, which does the same for every region:

```bash
npx medusa exec "$(node -p "require.resolve('@bitcoinsv-data/medusa-plugin-bsv/scripts/enable-bsv')")"
```

Run it from your Medusa backend folder. The path is looked up with Node, so it works when the packages sit in a parent folder, as they do in the standard starter.

Prices come from CoinGecko, then BananaBlocks, in the currency of the region. A payment session in a currency no price source quotes is refused with a message naming it.

## Options

**Required**

- `xpub`: the extended public key of a wallet account, at any depth. `tpub...` (test) or `xpub...` (live); the key decides test or live. Private keys are refused, and a key that cannot be read gives "Invalid wallet format: {reason}". It stays on your server: it is not stored in a payment session and not logged.

**Optional**

- `confirmations` (default `2`): confirmations needed before an order is paid. `1` takes about 10 min, `2` about 20 min. `0` risks double-spends.
- `priceLockSeconds` (default `600`): how long the BSV quote stays valid, from 300 to 1800.
- `paymentTolerance` (percent from `0` to `100`, default `0`): how much of the order may be missing and still count as paid. `1` allows a 1 % shortfall.
- `underpaymentTolerance` (a fraction): deprecated. Please use `paymentTolerance` instead.
- `overpaymentTolerance` (a fraction, default `0.05`): how much excess is allowed before the order is flagged as overpaid.
- `chainProviders` (default `["whatsonchain", "bananablocks", "bitails"]`): the data services that read the chain, in the order they are tried. An entry can be a name, or an object with `name` and, for a paid plan, `apiKey` and `limits` (`perSecond`, `perMinute`, `perDay`). `baseUrl` points a service at another address. Only change it for testing.
- `electrum` (optional, default off): a live link to an ElectrumR server, so orders appear within seconds. `electrum: {}` turns it on with `wss://sv2.satoshi.io:50004`; it needs outbound `wss://` on port 50004. If you omit it, payments are found by the 15 second job. `servers` and `maxSubscriptions` can also be set. With a `tpub`, name a test network server in `servers`, because the default one is live.
- `priceProviders` (default `["coingecko", "bananablocks"]`): where prices come from, in the order they are tried. `coingecko`, `bananablocks` and `whatsonchain` are known. An entry can also be an object with `name` and `apiKey`.
- `watchDays` (default `7`): how long an address with nothing in progress keeps being checked, so a late payment is still recorded.

## Data services

Payments are read from WhatsOnChain (`api.whatsonchain.com`), BananaBlocks (`bananablocks.com`) and Bitails (`api.bitails.io`). Prices come from CoinGecko (`api.coingecko.com`), then BananaBlocks, which is asked only when CoinGecko fails or times out. A payment counts once two of the chain services agree on it, so `chainProviders` needs at least two different ones. Your server needs outbound HTTPS to these hosts.

For a paid plan, give an object in `chainProviders` with `name`, `apiKey` and `limits`.

Nothing about the buyer is sent. The data services, and the ElectrumR server when it is on, see only the payment addresses and transactions we ask about, and your server's IP address.

## Background work

The `plugins` entry adds a scheduled job, `bsv-check-payments`, which Medusa runs every 15 seconds. It reads open checkouts and payments being confirmed at every run, and other addresses every 10 minutes for `watchDays` (7 days by default), so a late payment is still recorded.

When `electrum` is on, look in the server log for `Live payment detection is connected to wss://...` after the first job run.

## Orders

- A transaction is seen that pays the quoted amount (within your `paymentTolerance`): the order is placed with payment status **Awaiting**. With `confirmations` of `1` or `2`, a few satoshis sent to an address do not place an order.
- It reaches `confirmations` and covers the amount: **Captured**. Only fulfill captured orders.
- `confirmations` is `0`: **Captured** as soon as the payment is seen and covers the quote. The first transaction seen settles the address, even when it is short.
- **Underpaid:** the order stays **Awaiting**. Once the part payment confirms, the remainder is quoted on a new address.
- **Overpaid:** the order is captured, the admin order page shows the amount received with an **Overpaid** flag, and a warning goes to the server log. Refund the difference from your wallet.
- **The quote ran out and nothing was received:** the storefront re-quotes on the same address.
- **Paid after the quote ran out, checkout still open:** the payment is judged at the price the shopper was shown, as paid, underpaid or overpaid.
- **Paid to an address after it settled or was canceled:** the payment is recorded, never counted twice, and the order page shows **Paid late** with one row per payment.
- **A coin already recorded for another order:** not counted. One warning goes to the server log.
- **Never confirms:** the order stays **Awaiting**. Cancel it in the admin.
- **The shopper closes the page after paying:** the job places the order.
- **Medusa will not place the order:** it is tried again at every run for 2 hours, then every hour, for 3 days. After that, one error line goes to the log.

Each payment is read until it has 6 confirmations. If the money that paid an order leaves the chain, the order and payment status are not changed: the order page shows **Review required** with a note, and a line goes to the server log. When the payment is back, the note is cleared and the log says so.

## Alerts

These go to the server log and to the event `bsv.payment.attention` on Medusa's event bus, once per payment and kind. Subscribe to the event to send yourself an email or a message.

| Kind | When |
|---|---|
| `invalid` | Money that paid an order left the chain. |
| `paid_session_deleted` | Money was received for a cart whose payment session was deleted. |
| `order_not_placed` | Money is in but Medusa did not place the order within 3 days. |
| `late_payment` | Money arrived on an address that was already settled or canceled. |

The event data is `{ provider_id, kind, address, satoshis, txid, cart_id, order_id }`. `cart_id` and `order_id` are `null` when they cannot be found.

## Storefront

There is no hosted payment page. Your storefront renders the payment from the session's `data`. [`examples/checkout-page.js`](https://github.com/bitcoinsv-data/medusa-plugin-bsv/blob/main/examples/checkout-page.js) is a complete payment screen in plain JavaScript that you can port. It takes one optional setting, `STOREFRONT_URL`, which sends the shopper to `{STOREFRONT_URL}/order/{id}/confirmed` once the order is placed.

Key `data` fields: `address`, `amount_bsv` (8 decimals), `expected_satoshis`, `expected_fiat`, `fiat_amount` (order total), `currency_code`, `paid_fiat`, `paid_satoshis`, `bsv_price`, `price_locked_until` (Unix ms), `payment_uri`, `payment_status` (`0` none, `1` in progress, `2` settled), `confirmations`, `required_confirmations`, `txid`, `underpaid`, `overpaid`, `invalid`, `payments` (all addresses for the session) and `credits`.

The page should:

1. Show a QR code for `payment_uri`, which has the form `bitcoin:ADDRESS?sv&amount=AMOUNT`, and show the plain address and the amount, each with a copy button. Count down to `price_locked_until`.
2. When the quote expires, or after an underpayment confirms, call the re-quote route below. Do not create a new payment session.
3. Read the cart every 3 seconds until a payment is seen, then every 5 seconds, and render from the session data: `payment_status` `1` shows the receipt screen. The plugin places the order. Once `completed_at` is set and the session is not `underpaid`, complete the cart (`POST /store/carts/{id}/complete`), which returns that order, and send the customer to your order confirmation page. If the customer closes the page after paying, the plugin places the order anyway.
4. Show every text in `credits` near the payment details. It holds "Powered by CoinGecko" when CoinGecko gave the price, which its terms ask to be shown.

### Re-quoting

```
POST /store/bsv/payment-sessions/{payment_session_id}
x-publishable-api-key: pk_...
```

This refreshes the amount once the price lock has expired. If the session has a settled underpayment, it returns a new `address` for the remainder. The request body is ignored.

## Refunds

BSV payments are irreversible, and refunds cannot go through the provider. **Refund in the Medusa admin throws an error.** Send refunds from your wallet and record them outside Medusa.

## Testing

1. Set `xpub` to the `tpub` of a testnet wallet account.
2. Check out with BSV.
3. Pay from a testnet wallet.

A testnet compatible wallet must be used to make test payments. To go live, switch to the mainnet `xpub`. Prices still come from the live price sources. In test mode the data services are read at their test network endpoints.

From a clone of this repository, to run the unit tests:

```bash
npm ci
npm test
```

`npm test` runs the unit tests. They use public BIP32 test vectors and local copies of the documented service answers, and need no network. Tests that need a database run only when `BSV_TEST_DATABASE_URL` points to a PostgreSQL database. Without it they are skipped.

To try the checkout without a storefront, also from a clone of this repository:

```bash
export MEDUSA_URL=http://localhost:9000 ADMIN_EMAIL=... ADMIN_PASSWORD=...
node examples/create-cart.js
node examples/checkout-page.js <cart_id>   # http://localhost:8000, must be in storeCors
```

Both scripts sign in as an admin only to read a publishable key.

## License

MIT. See [LICENSE](LICENSE) for details.
