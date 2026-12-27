/**
 * A BSV checkout screen, standing in for the storefront that a merchant
 * would build:
 *
 *   - QR code for a bitcoin:ADDRESS?sv&amount=AMOUNT link, with an ADDRESS /
 *     WITH AMOUNT switch to a QR of the plain address, "Open in wallet", and
 *     the plain address and amount with copy-to-clipboard buttons
 *   - price lock countdown; on expiry the amount is re-quoted through the
 *     plugin's store route, keeping the address. While the route keeps the old
 *     quote, the page asks again every 15 seconds. A re-quote that fails
 *     reloads the page
 *   - the cart is read in one loop, every 2 seconds until a payment is seen
 *     and every 30 seconds after that, also after a failed read: the first
 *     sighting of a payment switches to the receipt screen, later reads
 *     advance the confirmation count. A new amount or address shows at the
 *     next read, and when the cart has no BSV session any more the page
 *     reloads, so the old address does not stay on screen
 *   - a transaction that was reverted or dropped brings the payment screen back
 *   - the receipt shows what was sent (BSV, and fiat at the quoted rate)
 *     against what was due, and any shortfall or excess
 *   - an underpayment is flagged as partial; once it confirms, the remainder
 *     is quoted on a fresh address at the current rate and "Pay remaining"
 *     returns to the payment screen for it
 *   - every text in the session's `credits` is shown near the payment details
 *     (it holds "Powered by CoinGecko" when CoinGecko gave the price)
 *
 * The order is placed server-side when the payment is seen, and marked paid
 * once it confirms. When the cart shows as completed and nothing is left to
 * pay, the page completes the cart (POST /store/carts/{id}/complete), which
 * returns that order, and sends the customer to
 * {STOREFRONT_URL}/order/{id}/confirmed. Without STOREFRONT_URL it shows
 * "Order placed".
 *
 *   MEDUSA_URL=https://store.example.com \
 *   ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=... \
 *   STOREFRONT_URL=https://shop.example.com \
 *   node examples/checkout-page.js <cart_id>
 *
 * It signs in as an admin only to read a publishable key, like create-cart.js.
 *
 * Then open http://localhost:8000. The page calls the Store API from the
 * browser, so that origin has to be in the backend's storeCors. A local
 * Medusa allows it by default; a remote one needs it added.
 *
 * MIT License
 *
 * Copyright (c) 2017-2023 btcpayserver
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

const http = require("http")

const PORT = Number(process.env.DEMO_PORT ?? 8000)
const MEDUSA = process.env.MEDUSA_URL ?? "http://localhost:9000"
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "admin@medusa.local"
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "supersecret"
const CART_ID = process.argv[2] ?? process.env.CART_ID ?? ""
const STOREFRONT_URL = (process.env.STOREFRONT_URL ?? "").replace(/[/]+$/, "")

async function getPublishableKey() {
  const auth = await fetch(`${MEDUSA}/auth/user/emailpass`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  }).then((r) => r.json())
  if (!auth.token) {
    throw new Error("Admin login failed. Check ADMIN_EMAIL / ADMIN_PASSWORD.")
  }

  const keys = await fetch(`${MEDUSA}/admin/api-keys?type=publishable&limit=1`, {
    headers: { Authorization: `Bearer ${auth.token}` },
  }).then((r) => r.json())
  const token = keys.api_keys?.[0]?.token
  if (!token) {
    throw new Error("No publishable API key found. Create one in Settings > Publishable API Keys.")
  }

  return token
}

const page = (publishableKey) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Pay with BSV</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/qrcodejs/1.0.0/qrcode.min.js" integrity="sha512-CNgIRecGo7nphbeZ04Sc13ka07paqdeTu0WR1IM4kNcpmBAUSHSQX0FslNhTDadL4O5SAGapGt4FodqL8My0mA==" crossorigin="anonymous" referrerpolicy="no-referrer"></script>
<style>
  :root {
    color-scheme: light dark;
    --bg: oklch(97% 0.004 80);
    --card: oklch(100% 0 0);
    --ink: oklch(22% 0.01 80);
    --muted: oklch(52% 0.015 80);
    --line: oklch(90% 0.006 80);
    --field: oklch(98% 0.003 80);
    --accent: oklch(72% 0.17 62);
    --ok: oklch(58% 0.16 150);
    --warn: oklch(62% 0.15 45);
    --err: oklch(55% 0.19 25);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      --bg: oklch(15% 0.008 80); --card: oklch(20% 0.008 80); --ink: oklch(96% 0.005 80);
      --muted: oklch(68% 0.012 80); --line: oklch(30% 0.008 80); --field: oklch(17% 0.008 80);
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; padding: clamp(16px, 4vw, 40px) 16px; background: var(--bg); color: var(--ink);
    font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif;
    display: flex; justify-content: center;
  }
  .card {
    width: 100%; max-width: 480px; background: var(--card);
    border: 1px solid var(--line); border-radius: 16px; overflow: hidden;
  }
  .header {
    display: flex; justify-content: space-between; align-items: baseline; gap: 12px;
    padding: 16px 24px; border-bottom: 1px solid var(--line); font-size: 14px;
  }
  .header .id { color: var(--muted); }
  .header .total { font-weight: 600; }
  .header-row {
    display: flex; justify-content: space-between; padding: 6px 24px; font-size: 13.5px;
    border-bottom: 1px solid var(--line);
  }
  .header-row span:first-child { color: var(--muted); }
  .body { padding: 24px; }
  .section-title {
    font-size: 11px; font-weight: 600; letter-spacing: 0.08em; text-transform: uppercase;
    color: var(--muted); margin: 0 0 10px;
  }
  .qr-block { display: flex; flex-direction: column; align-items: center; gap: 10px; margin-bottom: 24px; }
  .qr-switch { display: flex; gap: 6px; }
  .qr-switch button {
    border: 1px solid var(--line); background: transparent; color: var(--muted); cursor: pointer;
    padding: 5px 10px; border-radius: 999px; font-size: 11px; font-weight: 600; letter-spacing: 0.06em;
  }
  .qr-switch button.active { background: var(--accent); border-color: var(--accent); color: oklch(15% 0.02 62); }
  #qr { padding: 12px; background: #fff; border-radius: 12px; border: 1px solid var(--line); line-height: 0; }
  #qr img, #qr canvas { display: block; }
  .wallet-link { font-size: 13.5px; color: var(--accent); text-decoration: none; font-weight: 500; }
  .wallet-link:hover { text-decoration: underline; }
  label.field-label { display: block; font-size: 13.5px; margin: 14px 0 6px; }
  .copy {
    position: relative; display: flex; align-items: center; gap: 8px;
    border: 1px solid var(--line); border-radius: 10px; background: var(--field); overflow: hidden;
  }
  .copy input {
    flex: 1; min-width: 0; border: 0; background: transparent; color: var(--ink);
    font: 13px ui-monospace, SFMono-Regular, Menlo, monospace; padding: 11px 0 11px 12px; outline: none;
    text-overflow: ellipsis;
  }
  .copy button {
    flex: none; border: 0; background: transparent; color: var(--muted); cursor: pointer;
    padding: 10px 12px; display: inline-flex; line-height: 0;
  }
  .copy button:hover { color: var(--ink); }
  .copy .copied {
    position: absolute; inset: 0; display: none; align-items: center; justify-content: center; gap: 6px;
    background: var(--field); color: var(--ok); font-size: 13.5px; font-weight: 500;
  }
  .copy.is-copied .copied { display: flex; }
  .footer {
    display: flex; justify-content: space-between; align-items: center; gap: 12px;
    padding: 12px 24px; border-top: 1px solid var(--line); font-size: 12.5px; color: var(--muted);
  }
  .receipt { padding: 32px 24px; text-align: center; }
  .receipt .mark { width: 48px; height: 48px; margin: 0 auto 12px; color: var(--ok); }
  .receipt h2 { margin: 0 0 6px; font-size: 19px; letter-spacing: -0.01em; }
  .receipt p { margin: 0 0 8px; color: var(--muted); font-size: 14px; }
  .receipt .warn { color: var(--warn); }
  .receipt.is-short .mark { color: var(--warn); }
  .summary {
    display: grid; grid-template-columns: auto 1fr; gap: 6px 16px; margin: 16px 0 4px;
    padding: 12px 16px; border: 1px solid var(--line); border-radius: 10px;
    font-size: 13.5px; text-align: left;
  }
  .summary dt { color: var(--muted); }
  .summary dd { margin: 0; text-align: right; font-variant-numeric: tabular-nums; }
  .summary .fiat { color: var(--muted); }
  .summary .warn { font-weight: 600; }
  .txid {
    display: flex; align-items: center; justify-content: center; gap: 8px; margin: 14px auto;
    max-width: 100%; font-size: 12.5px; color: var(--muted);
  }
  .txid code {
    font: 12px ui-monospace, SFMono-Regular, Menlo, monospace; color: var(--ink);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 220px;
  }
  .txid button { border: 0; background: transparent; color: var(--muted); cursor: pointer; padding: 2px; line-height: 0; }
  .confs { display: flex; gap: 6px; justify-content: center; margin: 18px 0 8px; }
  .confs i { width: 44px; height: 4px; border-radius: 999px; background: var(--line); }
  .confs i.on { background: var(--accent); }
  .confs i.done { background: var(--ok); }
  .btn {
    display: inline-block; margin-top: 14px; padding: 10px 18px; border-radius: 10px; border: 0;
    background: var(--accent); color: oklch(15% 0.02 62); font-weight: 600; font-size: 14px; cursor: pointer;
  }
  .order { margin-top: 14px; font-weight: 600; color: var(--ok); }
  .err { color: var(--err); font-size: 13px; padding: 16px 24px; }
  .credits { margin: 0; padding: 0 24px 8px; font-size: 12px; color: var(--muted); }
  .hidden { display: none !important; }
</style>
</head>
<body>
  <div class="card">
    <!-- Payment screen -->
    <div id="payment">
      <div class="header">
        <span class="id" id="cart-label">Pay with BSV</span>
        <span class="total" id="cart-total">-</span>
      </div>
      <div id="paid-rows" class="hidden">
        <div class="header-row"><span>Paid amount</span><span id="paid-bsv">-</span></div>
        <div class="header-row"><span>Remaining amount</span><span id="remaining-bsv">-</span></div>
      </div>
      <div class="err hidden" id="dropped">Your previous transaction was reverted or dropped and did not settle this order. Use the payment details below to try again.</div>
      <div class="body">
        <div class="qr-block">
          <p class="section-title">Scan</p>
          <div class="qr-switch">
            <button type="button" id="qr-address" aria-label="Show QR Code without value">ADDRESS</button>
            <button type="button" id="qr-amount" class="active" aria-label="Show QR Code with value">WITH AMOUNT</button>
          </div>
          <a id="qr-link" href="#" target="_blank" rel="noopener"><div id="qr"></div></a>
          <a id="wallet-link" class="wallet-link" href="#" target="_blank" rel="noopener">Open in wallet</a>
        </div>

        <p class="section-title">Copy</p>
        <label class="field-label" for="address">Send BSV to this address:</label>
        <div class="copy" id="copy-address">
          <input id="address" type="text" readonly value="" />
          <button type="button" aria-label="Copy address" data-copy="address">${COPY_ICON}</button>
          <span class="copied">Copied ${CHECK_ICON}</span>
        </div>

        <label class="field-label" for="amount">Amount of BSV to send:</label>
        <div class="copy" id="copy-amount">
          <input id="amount" type="text" readonly value="" />
          <button type="button" aria-label="Copy amount" data-copy="amount">${COPY_ICON}</button>
          <span class="copied">Copied ${CHECK_ICON}</span>
        </div>
      </div>
      <div class="footer">
        <span>1 BSV = <span id="rate">-</span> <span id="currency"></span>, updates in <span id="time-left">--:--</span> min</span>
      </div>
    </div>

    <!-- Receipt screen -->
    <div id="receipt" class="receipt hidden">
      <div class="mark">${MARK_ICON}</div>
      <h2 id="receipt-title">Payment received</h2>
      <div class="txid">
        <span>txid</span>
        <code id="txid" title=""></code>
        <button type="button" aria-label="Copy transaction id" data-copy="txid">${COPY_ICON}</button>
      </div>
      <dl class="summary hidden" id="summary">
        <dt>Sent</dt><dd><span id="sent-bsv"></span> <span class="fiat" id="sent-fiat"></span></dd>
        <dt>Amount due</dt><dd id="due-fiat"></dd>
        <dt class="warn hidden" id="diff-label"></dt><dd class="warn hidden" id="diff-fiat"></dd>
      </dl>
      <div id="settled">
        <p class="warn hidden" id="overpaid">Contact the store about a refund of the extra amount.</p>
        <div class="confs"><i id="c0"></i><i id="c1"></i><i id="c2"></i></div>
        <p id="conf-text">Waiting for network confirmation</p>
        <p id="order-note">Your order is marked paid once the payment confirms. You can close this page.</p>
        <p class="order" id="order"></p>
      </div>
      <div id="underpaid" class="hidden">
        <p id="underpaid-conf"></p>
        <p id="underpaid-wait">The remaining amount can be paid once this payment has confirmed. You can leave this page open.</p>
        <button class="btn hidden" id="pay-remaining" type="button">Pay remaining</button>
      </div>
    </div>

    <p class="credits" id="credits"></p>
    <div id="error" class="err hidden"></div>
  </div>

<script>
  const CART_ID = ${JSON.stringify(CART_ID)}
  const MEDUSA = ${JSON.stringify(MEDUSA)}
  const KEY = ${JSON.stringify(publishableKey)}
  const STOREFRONT_URL = ${JSON.stringify(STOREFRONT_URL)}
  const SATS = 100000000
  let FINAL_CONFIRMATIONS = 2

  const $ = (id) => document.getElementById(id)
  const bsv = (sats) => (sats / SATS).toFixed(8)

  let session = null
  let cart = null
  let qr = null
  let timer = null
  let pollTimer = null
  let pollRun = 0
  let placedOrder = null
  // The address of the last payment the store reported.
  let paidAddress = null
  // When the page last asked for a new price, and how many answers it got.
  let requotedAt = 0
  let requotes = 0
  // What the payment screen shows.
  let drawn = ""
  // The QR shows the payment link with the amount until the shopper picks the plain address.
  let qrWithAmount = true

  // ---- Data -------------------------------------------------------------

  const fetchCart = async () => {
    const res = await fetch(MEDUSA + "/store/carts/" + CART_ID, {
      headers: { "x-publishable-api-key": KEY },
    })
    if (!res.ok) throw new Error("Cart request failed with " + res.status)
    cart = (await res.json()).cart
    return cart
  }

  const NO_SESSION = "No BSV session on this cart."

  // A canceled session takes no payment any more.
  const findSession = () =>
    (cart.payment_collection?.payment_sessions ?? []).find((s) =>
      s.provider_id.startsWith("pp_bsv_") && !s.data.canceled_at
    )

  // The plugin's price refresh: re-quotes the active address, or hands out the
  // next one once a settled underpayment leaves a remainder.
  const requote = async () => {
    const res = await fetch(
      MEDUSA + "/store/bsv/payment-sessions/" + session.id,
      { method: "POST", headers: { "x-publishable-api-key": KEY } }
    )
    if (!res.ok) throw new Error("Re-quote failed with " + res.status)
    const { payment_session } = await res.json()
    if (payment_session.data.canceled_at) throw new Error(NO_SESSION)
    session = { ...session, ...payment_session }
    requotes++
    return session
  }

  // The plugin has placed the order already: this returns it.
  const completeCart = async () => {
    const res = await fetch(MEDUSA + "/store/carts/" + CART_ID + "/complete", {
      method: "POST",
      headers: { "x-publishable-api-key": KEY },
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok || body.type !== "order") throw new Error("Cart completion failed with " + res.status)
    return body.order
  }

  // ---- Payment screen ---------------------------------------------------

  // The currency's decimals, and more when rounding to them would move the
  // amount by 1% or more, so a small amount never shows as zero:
  // a remainder of 0.004 USD shows as 0.004 USD, not 0.00 USD.
  const fiat = (amount) => {
    const value = Number(amount)
    const currency = String(session.data.currency_code).toUpperCase()
    let digits = new Intl.NumberFormat(undefined, { style: "currency", currency }).resolvedOptions().maximumFractionDigits
    if (value !== 0) {
      while (digits < 20 && Math.abs(Number(value.toFixed(digits)) - value) / Math.abs(value) >= 0.01) digits++
    }
    return value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits }) + " " + currency
  }

  const quoteOf = (d) => [d.address, d.expected_satoshis, d.fiat_amount, d.price_locked_until].join()

  const renderPayment = () => {
    const d = session.data
    drawn = quoteOf(d)
    const currency = String(d.currency_code).toUpperCase()
    const amount = bsv(d.expected_satoshis)
    const uri = d.payment_uri

    $("credits").textContent = (d.credits || []).join(" · ")
    $("cart-total").textContent = fiat(d.fiat_amount)

    // Settled underpayments are carried in fiat, valued at the rate they were
    // quoted at; the remainder is what this address is quoted for.
    if (d.paid_fiat > 0) {
      $("paid-rows").classList.remove("hidden")
      $("paid-bsv").textContent = fiat(d.paid_fiat)
      $("remaining-bsv").textContent = fiat(d.expected_fiat)
    } else {
      $("paid-rows").classList.add("hidden")
    }

    // The payment to this address, or the one the order was placed for, is no longer there.
    const dropped = d.address === paidAddress || (cart.completed_at && !(d.paid_fiat > 0))
    $("dropped").classList.toggle("hidden", !dropped)

    $("address").value = d.address
    $("amount").value = amount
    $("rate").textContent = Number(d.bsv_price).toLocaleString()
    $("currency").textContent = currency
    $("wallet-link").href = uri
    // The QR links to the payment link in both modes; only the picture follows the switch.
    $("qr-link").href = uri

    renderQr()
    startTimer(d.price_locked_until)
  }

  // The QR follows the switch: the payment link with the amount, or the plain address.
  const renderQr = () => {
    const d = session.data
    const text = qrWithAmount ? d.payment_uri : d.address

    $("qr-amount").classList.toggle("active", qrWithAmount)
    $("qr-address").classList.toggle("active", !qrWithAmount)
    $("qr").innerHTML = ""
    qr = new QRCode($("qr"), { text, width: 160, height: 160, correctLevel: QRCode.CorrectLevel.M })
  }

  $("qr-address").addEventListener("click", () => {
    qrWithAmount = false
    renderQr()
  })

  $("qr-amount").addEventListener("click", () => {
    qrWithAmount = true
    renderQr()
  })

  // At 00:00 the amount is re-quoted. The server keeps the old quote while it
  // sees a payment for it, or cannot check for one: the page then asks again
  // every 15 seconds.
  const startTimer = (until) => {
    clearInterval(timer)
    const tick = async () => {
      const left = Math.max(Math.floor((until - Date.now()) / 1000), 0)
      $("time-left").textContent =
        String(Math.floor(left / 60)).padStart(2, "0") + ":" + String(left % 60).padStart(2, "0")
      if (left <= 0 && Date.now() - requotedAt >= 15000) {
        requotedAt = Date.now()
        clearInterval(timer)
        await refresh()
      }
    }
    tick()
    timer = setInterval(tick, 1000)
  }

  // A failed re-quote reloads the page, so no expired amount stays on screen.
  const refresh = async () => {
    try {
      await requote()
      renderPayment()
    } catch {
      location.reload()
    }
  }

  // ---- Receipt screen ---------------------------------------------------

  const showReceipt = async (payment) => {
    const d = session.data

    $("payment").classList.add("hidden")
    $("receipt").classList.remove("hidden")
    $("credits").textContent = (d.credits || []).join(" · ")
    const txid = payment.txid || d.txid || ""
    $("txid").textContent = txid
    $("txid").title = txid
    document.querySelector(".txid").classList.toggle("hidden", !txid)

    // Valued at the quoted rate, like the plugin values payments. The BSV
    // amount comes first: it is what the customer's wallet shows.
    const sentFiat = d.expected_fiat * (payment.value / d.expected_satoshis)
    const diffFiat = sentFiat - d.expected_fiat
    const short = payment.value < d.expected_satoshis
    const over = !short && diffFiat >= 0.01
    renderSummary(payment.value, sentFiat, short ? "Still to pay" : over ? "Extra sent" : null, Math.abs(diffFiat))
    $("receipt").classList.toggle("is-short", short)
    $("receipt-title").textContent = short ? "Partial payment received" : "Payment received"

    if (short) {
      // The remainder can only be paid once this payment settles and the
      // plugin hands out the next address, so the button waits for that.
      $("settled").classList.add("hidden")
      $("underpaid").classList.remove("hidden")
      renderConfirmations(payment.status, "underpaid-conf")
      await offerRemainder()
      return
    }

    $("underpaid").classList.add("hidden")
    $("settled").classList.remove("hidden")
    $("overpaid").classList.toggle("hidden", !over)
    renderConfirmations(payment.status)
  }

  const renderSummary = (sats, sentFiat, diffLabel, diffFiat) => {
    $("summary").classList.remove("hidden")
    $("sent-bsv").textContent = bsv(sats) + " BSV"
    $("sent-fiat").textContent = "(≈ " + fiat(sentFiat) + ")"
    $("due-fiat").textContent = fiat(session.data.expected_fiat)
    $("diff-label").classList.toggle("hidden", !diffLabel)
    $("diff-fiat").classList.toggle("hidden", !diffLabel)
    $("diff-label").textContent = diffLabel ?? ""
    $("diff-fiat").textContent = fiat(diffFiat)
  }

  // Asks the plugin for the next address. Until the underpayment has settled
  // there is none, and the customer is asked to wait.
  const offerRemainder = async () => {
    const before = session.data.address
    try {
      await requote()
    } catch {}
    const ready = session.data.address !== before && session.data.payment_status === 0
    $("pay-remaining").classList.toggle("hidden", !ready)
    $("underpaid-wait").classList.toggle("hidden", ready)
    if (ready) {
      $("pay-remaining").textContent = "Pay remaining " + fiat(session.data.expected_fiat)
    }
  }

  const renderConfirmations = (status, textId = "conf-text") => {
    ;[0, 1, 2].forEach((i) => {
      const el = $("c" + i)
      el.className = status >= i ? (i === FINAL_CONFIRMATIONS ? "done" : "on") : ""
    })
    $("c2").classList.toggle("hidden", FINAL_CONFIRMATIONS < 2)
    $("order-note").classList.toggle("hidden", status >= FINAL_CONFIRMATIONS)
    $(textId).textContent =
      status >= FINAL_CONFIRMATIONS
        ? "Transaction confirmed"
        : status === 1
        ? "1 confirmation, waiting for 1 more"
        : "Seen on the network, waiting for confirmation"
  }

  const shown = (id) => !$(id).classList.contains("hidden")

  // Back to the payment screen: for the remainder of a short payment, or when
  // the network dropped the payment.
  const payAgain = () => {
    $("receipt").classList.add("hidden")
    $("payment").classList.remove("hidden")
    renderPayment()
  }

  $("pay-remaining").addEventListener("click", async () => {
    try {
      await requote()
      payAgain()
      startPolling()
    } catch (error) {
      showError(error.message)
    }
  })

  // ---- Polling ----------------------------------------------------------

  // What was sent: settled, what the address was paid; seen, what was counted
  // on it so far, so a short payment shows at once.
  const sentSatoshis = (d) =>
    d.payment_status === 2
      ? d.paid_satoshis
      : d.payment_status === 1
      ? d.seen_satoshis ?? d.expected_satoshis
      : d.expected_satoshis

  // The server watches the chain; the page only reads the cart, one read at a
  // time: every 2 seconds until a payment is seen, then every 30 seconds.
  // A failed read keeps the same interval.
  const startPolling = () => {
    clearTimeout(pollTimer)
    const run = ++pollRun
    let seen = false

    const poll = async () => {
      let stop = false
      try {
        const before = requotes
        await fetchCart()
        // A read that was on its way when a new price came is older than that price.
        if (before === requotes) session = findSession()
        if (!session) {
          location.reload()
          return
        }
        const d = session.data
        // Never "Transaction confirmed" before a block, even for a session saved with 0.
        FINAL_CONFIRMATIONS = Math.max(1, d.required_confirmations ?? 2)
        // A dropped payment brings the payment screen back. A short payment
        // keeps its receipt, with the button that pays the remainder.
        const offered = $("receipt").classList.contains("is-short") && shown("pay-remaining")
        if (d.payment_status === 0 && shown("receipt") && !offered) payAgain()
        if (d.payment_status === 0 && shown("payment") && quoteOf(d) !== drawn) renderPayment()
        seen = d.payment_status !== 0 || shown("receipt")
        if (d.payment_status !== 0) {
          paidAddress = d.address
          clearInterval(timer)
          await showReceipt({
            txid: d.txid,
            status: d.confirmations,
            value: sentSatoshis(d),
          })
        }
        if (cart.completed_at && d.payment_status !== 0 && !d.underpaid && !placedOrder) {
          placedOrder = await completeCart()
          if (STOREFRONT_URL) {
            stop = true
            window.location.href = STOREFRONT_URL + "/order/" + placedOrder.id + "/confirmed"
          } else {
            $("order").textContent = "Order placed"
          }
        }
        if (placedOrder && d.payment_status === 2 && !d.underpaid) stop = true
      } catch {
        // Read again at the same interval.
      }
      if (stop || run !== pollRun) return
      pollTimer = setTimeout(poll, seen ? 30000 : 2000)
    }

    poll()
  }

  // ---- Copy to clipboard ------------------------------------------------

  const copyText = async (text) => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      const area = document.createElement("textarea")
      area.value = text
      document.body.appendChild(area)
      area.select()
      document.execCommand("copy")
      area.remove()
    }
  }

  document.querySelectorAll("[data-copy]").forEach((button) => {
    button.addEventListener("click", async () => {
      const source = $(button.dataset.copy)
      await copyText(source.value ?? source.textContent)
      const box = button.closest(".copy")
      if (box) {
        box.classList.add("is-copied")
        setTimeout(() => box.classList.remove("is-copied"), 1500)
      } else {
        // Bare icon (txid on the receipt): swap it for the check mark briefly.
        const icon = button.innerHTML
        button.innerHTML = ${JSON.stringify(CHECK_ICON)}
        button.style.color = "var(--ok)"
        setTimeout(() => { button.innerHTML = icon; button.style.color = "" }, 1500)
      }
    })
  })

  // ---- Boot -------------------------------------------------------------

  const showError = (message) => {
    $("error").textContent = message
    $("error").classList.remove("hidden")
  }

  // Tried again every 2 seconds until it works, like the reads that follow.
  const boot = async () => {
    try {
      await fetchCart()
      session = findSession()
      if (!session) throw new Error(NO_SESSION)
      $("error").classList.add("hidden")

      // Reloaded after paying: show the receipt from the stored session data.
      const d = session.data
      if (d.payment_status !== 0) {
        FINAL_CONFIRMATIONS = Math.max(1, d.required_confirmations ?? 2)
        await showReceipt({
          txid: d.txid,
          status: d.confirmations,
          value: sentSatoshis(d),
        })
        startPolling()
        return
      }

      renderPayment()
      startPolling()
    } catch (error) {
      showError(error.message)
      setTimeout(boot, 2000)
    }
  }

  boot()
</script>
</body>
</html>`

const COPY_ICON =
  '<svg width="18" height="20" viewBox="0 0 22 24" fill="none" aria-hidden="true"><path d="M15.5 1H3.5C2.4 1 1.5 1.9 1.5 3V17H3.5V3H15.5V1ZM18.5 5H7.5C6.4 5 5.5 5.9 5.5 7V21C5.5 22.1 6.4 23 7.5 23H18.5C19.6 23 20.5 22.1 20.5 21V7C20.5 5.9 19.6 5 18.5 5ZM18.5 21H7.5V7H18.5V21Z" fill="currentColor"/></svg>'
const CHECK_ICON =
  '<svg width="18" height="18" viewBox="0 0 28 28" fill="none" aria-hidden="true"><path d="M4.05 14a9.86 9.86 0 1 1 19.71 0 9.86 9.86 0 0 1-19.71 0Z" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/><path d="M9.52 14l3.29 3.29 5.47-5.48" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/></svg>'
const MARK_ICON =
  '<svg width="48" height="48" viewBox="0 0 28 28" fill="none" aria-hidden="true"><path d="M4.05 14a9.86 9.86 0 1 1 19.71 0 9.86 9.86 0 0 1-19.71 0Z" stroke="currentColor" stroke-width="1.6"/><path d="M9.52 14l3.29 3.29 5.47-5.48" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>'

async function main() {
  if (!CART_ID) {
    console.error("Pass a cart id: node examples/checkout-page.js <cart_id>")
    process.exit(1)
  }

  const publishableKey = await getPublishableKey()
  const html = page(publishableKey)

  http
    .createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
      res.end(html)
    })
    .listen(PORT, () => {
      console.log(`Checkout demo for ${CART_ID} on http://localhost:${PORT}`)
    })
}

main().catch((error) => {
  console.error(`\nERROR: ${error.message}`)
  process.exit(1)
})
