// The Stripe API as the e2e dev server sees it (stripe-redirect.mjs sends
// api.stripe.com here). Plain HTTP on loopback, state in memory. It answers
// only the calls below; any other path is a 501, so a new call fails loudly.
//
// A spec sets a customer up with POST /_fake/customer
//   { customer, subscriptions?: string[], fail?: boolean, holdMs?: number }
// and reads it back with GET /_fake/customer?customer=<id>. `fail` answers that
// customer's subscription list with a 500, `holdMs` delays it. Each customer is
// its own, so specs running side by side do not meet.
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const SUBSCRIPTION_PATH = /^\/v1\/subscriptions\/([^/]+)$/

/** @param {number} status @param {string} message @param {object} [more] */
const stripeError = (status, message, more) => ({
  status,
  body: { error: { type: 'invalid_request_error', message, ...more } },
})

/** @param {string} url @param {object[]} data */
const list = (url, data) => ({
  status: 200,
  body: { object: 'list', data, has_more: false, url },
})

export function createFakeStripe() {
  /** @type {Map<string, { subscriptions: { id: string, object: string, customer: string, status: string }[], fail: boolean, holdMs: number }>} */
  const customers = new Map()

  /** @param {string} body */
  function setUp(body) {
    const { customer, subscriptions = [], fail = false, holdMs = 0 } = JSON.parse(body)
    customers.set(customer, {
      subscriptions: subscriptions.map((/** @type {string} */ id) => ({
        id,
        object: 'subscription',
        customer,
        status: 'active',
      })),
      fail,
      holdMs,
    })
    return { status: 200, body: { ok: true } }
  }

  /** @param {string} customer */
  async function subscriptionsOf(customer) {
    const held = customers.get(customer)
    if (held?.holdMs) await delay(held.holdMs)
    if (held?.fail) return stripeError(500, 'The fake was told to fail.', { type: 'api_error' })
    return list('/v1/subscriptions', held?.subscriptions ?? [])
  }

  /** @param {string} id @param {boolean} cancel */
  function oneSubscription(id, cancel) {
    const found = [...customers.values()]
      .flatMap((held) => held.subscriptions)
      .find((subscription) => subscription.id === id)
    if (!found) {
      return stripeError(404, `No such subscription: '${id}'`, {
        code: 'resource_missing',
        param: 'id',
      })
    }
    if (cancel) found.status = 'canceled'
    return { status: 200, body: found }
  }

  /** @param {string} method @param {URL} url @param {string} body */
  async function answer(method, url, body) {
    const customer = url.searchParams.get('customer') ?? ''
    const route = `${method} ${url.pathname}`
    if (route === 'GET /') return { status: 200, body: { ok: true } }
    if (route === 'POST /_fake/customer') return setUp(body)
    if (route === 'GET /_fake/customer') {
      return { status: 200, body: customers.get(customer) ?? { subscriptions: [] } }
    }
    if (route === 'GET /v1/checkout/sessions') return list(url.pathname, [])
    if (route === 'GET /v1/subscriptions') return subscriptionsOf(customer)
    const id = SUBSCRIPTION_PATH.exec(url.pathname)?.[1]
    if (id && (method === 'GET' || method === 'DELETE')) {
      return oneSubscription(id, method === 'DELETE')
    }
    return stripeError(501, `fake-stripe does not answer ${route}`)
  }

  return createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const { status, body: reply } = await answer(req.method ?? 'GET', url, body)
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify(reply))
  })
}

// Started only when run as a script, so a test can import the server above.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.E2E_FAKE_STRIPE_PORT)
  if (!Number.isInteger(port) || port <= 0) {
    process.stderr.write('fake-stripe: E2E_FAKE_STRIPE_PORT must be set to a port number\n')
    process.exit(1)
  }
  createFakeStripe().listen(port, '127.0.0.1', () => {
    process.stdout.write(`fake-stripe listening on http://127.0.0.1:${port}\n`)
  })
}
