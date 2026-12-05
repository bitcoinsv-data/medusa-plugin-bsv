/**
 * Creates a cart with a BSV payment session and prints its id, ready
 * to hand to checkout-page.js. Stands in for the storefront's cart and
 * checkout steps, so the payment screen can be exercised on its own.
 *
 *   MEDUSA_URL=https://store.example.com \
 *   ADMIN_EMAIL=you@example.com ADMIN_PASSWORD=... \
 *   node examples/create-cart.js
 *
 * It signs in as an admin only to read a publishable key; everything after
 * that goes through the Store API, the way a storefront would.
 *
 * Zero dependencies; needs Node 22 or later, like the plugin.
 */

const MEDUSA = process.env.MEDUSA_URL ?? "http://localhost:9000"
const ADMIN_EMAIL = process.env.ADMIN_EMAIL ?? "admin@medusa.local"
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD ?? "supersecret"
const PROVIDER = process.env.PROVIDER ?? "pp_bsv_bsv"
const REGION_ID = process.env.REGION_ID ?? ""

const die = (msg, extra) => {
  console.error(`\nERROR: ${msg}`)
  if (extra !== undefined) console.error(JSON.stringify(extra, null, 2))
  process.exit(1)
}

async function json(url, init = {}) {
  const res = await fetch(url, init)
  const text = await res.text()
  let body
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    die(`${init.method ?? "GET"} ${url} returned non-JSON (HTTP ${res.status})`, text.slice(0, 400))
  }
  if (!res.ok) die(`${init.method ?? "GET"} ${url} failed (HTTP ${res.status})`, body)
  return body
}

async function main() {
  console.log(`backend: ${MEDUSA}`)

  const auth = await json(`${MEDUSA}/auth/user/emailpass`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }),
  })
  if (!auth.token) die(`Admin login to ${MEDUSA} failed. Set MEDUSA_URL, ADMIN_EMAIL and ADMIN_PASSWORD.`, auth)

  const keys = await json(`${MEDUSA}/admin/api-keys?type=publishable&limit=1`, {
    headers: { Authorization: `Bearer ${auth.token}` },
  })
  const pk = keys.api_keys?.[0]?.token
  if (!pk) die("No publishable API key found. Create one in Settings > Publishable API Keys.")
  console.log(`publishable key: ${pk.slice(0, 12)}...`)

  const H = { "Content-Type": "application/json", "x-publishable-api-key": pk }

  const { regions } = await json(`${MEDUSA}/store/regions`, { headers: H })
  if (!regions?.length) die("No regions found.")
  const region = REGION_ID
    ? regions.find((r) => r.id === REGION_ID)
    : regions[0]
  if (!region) {
    die(
      `Region ${REGION_ID} not found. Available: ` +
        regions.map((r) => `${r.name} (${r.id})`).join(", ")
    )
  }
  if (!REGION_ID && regions.length > 1) {
    console.log(
      `Note: ${regions.length} regions exist, so the first is used. ` +
        "Set REGION_ID to choose another."
    )
  }
  console.log(`region: ${region.name} (${region.id}, ${region.currency_code})`)

  const { products } = await json(
    `${MEDUSA}/store/products?region_id=${region.id}&limit=50` +
      "&fields=id,title,*variants,*variants.calculated_price",
    { headers: H }
  )

  // A variant with no price in the region's currency cannot be added to a
  // cart, so skip to one that has been priced rather than failing later on.
  let product, variant
  for (const p of products ?? []) {
    const priced = (p.variants ?? []).find(
      (v) => v.calculated_price?.calculated_amount != null
    )
    if (priced) {
      product = p
      variant = priced
      break
    }
  }
  const currency = region.currency_code.toUpperCase()
  if (!variant) {
    die(
      products?.length
        ? `No variant is priced in ${currency}. Add prices for region "${region.name}".`
        : "No products found. Is the publishable key linked to a sales channel with products?"
    )
  }
  console.log(
    `product: ${product.title} / ${variant.title} (${variant.id})` +
      `, price ${variant.calculated_price.calculated_amount} ${currency}`
  )

  const { cart } = await json(`${MEDUSA}/store/carts`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ region_id: region.id, email: "test@example.com" }),
  })
  console.log(`cart: ${cart.id}`)

  await json(`${MEDUSA}/store/carts/${cart.id}/line-items`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ variant_id: variant.id, quantity: 1 }),
  })
  console.log("line item added")

  const { shipping_options } = await json(
    `${MEDUSA}/store/shipping-options?cart_id=${cart.id}`,
    { headers: H }
  )
  const address = {
    first_name: "Test",
    last_name: "Buyer",
    address_1: "1 Test Street",
    city: "Copenhagen",
    country_code: region.countries?.[0]?.iso_2 ?? "dk",
    postal_code: "2100",
  }
  await json(`${MEDUSA}/store/carts/${cart.id}`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ shipping_address: address, billing_address: address }),
  })

  if (shipping_options?.length) {
    await json(`${MEDUSA}/store/carts/${cart.id}/shipping-methods`, {
      method: "POST",
      headers: H,
      body: JSON.stringify({ option_id: shipping_options[0].id }),
    })
    console.log(`shipping: ${shipping_options[0].name}`)
  } else {
    console.log("WARNING: No shipping options for this region, so the order may not complete.")
  }

  const { payment_collection } = await json(`${MEDUSA}/store/payment-collections`, {
    method: "POST",
    headers: H,
    body: JSON.stringify({ cart_id: cart.id }),
  })

  const created = await json(
    `${MEDUSA}/store/payment-collections/${payment_collection.id}/payment-sessions`,
    { method: "POST", headers: H, body: JSON.stringify({ provider_id: PROVIDER }) }
  )

  const sessions = created.payment_collection?.payment_sessions ?? []
  const session = sessions[sessions.length - 1]
  if (!session) die("No payment session was created.", created)
  const d = session.data ?? {}
  if (!d.address) {
    die(
      `Session has no BSV address. Is "${PROVIDER}" enabled on region "${region.name}"?`,
      session
    )
  }

  console.log("\n" + "-".repeat(52))
  console.log(`address     ${d.address}`)
  console.log(`satoshis    ${d.expected_satoshis}`)
  console.log(`BSV         ${d.amount_bsv}`)
  console.log(`fiat        ${d.expected_fiat} ${currency}`)
  console.log(`bsv_price   ${d.bsv_price}`)
  console.log(`status      ${d.payment_status}`)
  console.log(`lock until  ${new Date(d.price_locked_until).toISOString()}`)
  console.log("-".repeat(52))
  console.log(`\n${d.payment_uri}`)
  console.log(`\nNow open the visual checkout:\n  node examples/checkout-page.js ${cart.id}`)
}

main().catch((e) => die(e.message))
