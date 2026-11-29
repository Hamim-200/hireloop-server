// Verifies the checkout amount and metadata for a fresh (non-premium) user.
import "dotenv/config"
import Stripe from "stripe"

const CLIENT = "http://localhost:3000"
const stripe = new Stripe(process.env.STRIPE_SECRET_KEY)

const configured = process.env.STRIPE_PRICE_ID
  ? await stripe.prices.retrieve(process.env.STRIPE_PRICE_ID)
  : null
console.log(
  "configured price:",
  configured
    ? `${configured.unit_amount} ${configured.currency} (${configured.id})`
    : "none"
)

const email = `part4.price.${Date.now()}@hireloop.dev`
const password = "password123"
const jsonHeaders = { "content-type": "application/json", origin: CLIENT }

await fetch(`${CLIENT}/api/auth/sign-up/email`, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ name: "Part4 Price", email, password, role: "seeker" }),
})

const login = await fetch(`${CLIENT}/api/auth/sign-in/email`, {
  method: "POST",
  headers: jsonHeaders,
  body: JSON.stringify({ email, password }),
})
const loginData = await login.json()
const userId = loginData?.user?.id
const cookies = (login.headers.getSetCookie?.() ?? [])
  .map((value) => value.split(";")[0])
  .join("; ")

const res = await fetch(`${CLIENT}/api/checkout_sessions`, {
  method: "POST",
  headers: {
    Accept: "application/json",
    "content-type": "application/json",
    cookie: cookies,
  },
  body: JSON.stringify({ returnTo: "/browse-jobs/6b0066b1905c9429012aa893" }),
})
const data = await res.json()
console.log("checkout status:", res.status)

const sessionId = String(data.url ?? "").match(/cs_test_[A-Za-z0-9]+/)?.[0]
let amount = null
if (sessionId) {
  const session = await stripe.checkout.sessions.retrieve(sessionId)
  amount = {
    amount_total: session.amount_total,
    currency: session.currency,
    metadata: session.metadata,
    lineItems: session.line_items,
  }
}
console.log("session:", JSON.stringify({ sessionId, amount }))
console.log("PRICE_JSON " + JSON.stringify({ email, userId, sessionId }))
