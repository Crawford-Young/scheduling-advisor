// @vitest-environment node
// The e2e dev server's Stripe calls: the real SDK in a child process with the
// preload Playwright gives the server, against the local fake over HTTP.
import { execFile } from 'node:child_process'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { fileURLToPath } from 'node:url'
import { http, passthrough } from 'msw'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createFakeStripe } from '../e2e/support/fake-stripe.mjs'
import { server as mockServer } from '../mocks/server'

const PRELOAD = fileURLToPath(new URL('../e2e/support/stripe-redirect.mjs', import.meta.url))
const ROOT = fileURLToPath(new URL('../..', import.meta.url))
const customer = 'cus_unit'
let fake: Server
let root: string

beforeAll(async () => {
  fake = createFakeStripe()
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
  root = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/`
})
// The shared setup drops handlers after each test.
beforeEach(() => mockServer.use(http.all(`${root}*`, () => passthrough())))
afterAll(() => new Promise((resolve) => fake.close(resolve)))

/** Runs `body` in Node with the preload and returns what it printed as JSON. */
function run(body: string, target: string | null = root): Promise<unknown> {
  const script = `
    import Stripe from 'stripe'
    import https from 'node:https'
    const stripe = new Stripe('sk_test_unit', { maxNetworkRetries: 0 })
    const said = async (work) => {
      try { return await work() } catch (error) {
        return { status: error.statusCode, code: error.code, message: error.detail?.message ?? error.message }
      }
    }
    console.log(JSON.stringify(await (async () => { ${body} })()))`
  const env: NodeJS.ProcessEnv = { NODE_ENV: 'test', PATH: process.env.PATH }
  if (target) env.E2E_FAKE_STRIPE_ROOT = target
  return new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [`--import=${PRELOAD}`, '--input-type=module', '-e', script],
      { cwd: ROOT, env },
      (error, stdout) => (error ? reject(error) : resolve(JSON.parse(stdout))),
    )
  })
}

function control(body: object): Promise<Response> {
  return fetch(`${root}_fake/customer`, { method: 'POST', body: JSON.stringify(body) })
}

describe('the e2e fake Stripe', () => {
  it('answers the SDK: lists, reads and cancels a seeded subscription', async () => {
    await control({ customer, subscriptions: ['sub_unit'] })
    const answer = await run(`
      const listed = await stripe.subscriptions.list({ customer: '${customer}', status: 'all' })
      const cancelled = await stripe.subscriptions.cancel('sub_unit')
      const read = await stripe.subscriptions.retrieve('sub_unit')
      const sessions = await stripe.checkout.sessions.list({ status: 'open', limit: 100 })
      return [listed.data.map((s) => s.status), cancelled.status, read.status, sessions.data]`)
    expect(answer).toEqual([['active'], 'canceled', 'canceled', []])
    const state = await fetch(`${root}_fake/customer?customer=${customer}`)
    expect(await state.json()).toMatchObject({ subscriptions: [{ status: 'canceled' }] })
  })

  it('keeps customers apart', async () => {
    await control({ customer, subscriptions: ['sub_unit'] })
    expect(
      await run(`return (await stripe.subscriptions.list({ customer: 'cus_other' })).data`),
    ).toEqual([])
  })

  it('fails the subscription list of a customer told to fail', async () => {
    await control({ customer, subscriptions: ['sub_unit'], fail: true })
    expect(
      await run(`return said(() => stripe.subscriptions.list({ customer: '${customer}' }))`),
    ).toMatchObject({ status: 500 })
  })

  it('holds the subscription list for the time asked', async () => {
    await control({ customer, subscriptions: [], holdMs: 300 })
    const waited = await run(`
      const start = performance.now()
      await stripe.subscriptions.list({ customer: '${customer}' })
      return performance.now() - start`)
    expect(waited).toBeGreaterThanOrEqual(290)
  })

  it('says resource_missing for a subscription it does not hold', async () => {
    expect(await run(`return said(() => stripe.subscriptions.retrieve('sub_none'))`)).toMatchObject(
      { status: 404, code: 'resource_missing' },
    )
  })

  it('answers 501 for any other path', async () => {
    expect(await run(`return said(() => stripe.customers.create({ name: 'Unit' }))`)).toMatchObject(
      { status: 501, message: expect.stringContaining('POST /v1/customers') },
    )
  })
})

describe('the Stripe redirect', () => {
  const blocked = { message: expect.stringContaining('blocked in e2e') }

  it('sends api.stripe.com to the fake in every call form', async () => {
    const answer = await run(`
      const status = (start) => new Promise((resolve, reject) =>
        start((res) => { res.resume(); resolve(res.statusCode) }).on('error', reject).end())
      const url = 'https://api.stripe.com/v1/nothing'
      return [
        await status((cb) => https.request(url, cb)),
        await status((cb) => https.get(new URL(url), { method: 'GET' }, cb)),
        await status((cb) => https.get({ hostname: 'API.stripe.com', path: '/v1/nothing' }, cb)),
        (await fetch(url)).status,
        (await fetch(new Request(url))).status,
      ]`)
    expect(answer).toEqual([501, 501, 501, 501, 501])
  })

  it('refuses every other Stripe host', async () => {
    expect(
      await run(`return [
        await said(() => https.request('https://files.stripe.com/v1/files')),
        await said(() => fetch('https://checkout.stripe.com/c/pay')),
        await said(() => https.request({ host: 'api.stripe.com.' })),
        await said(() => https.request({ host: 'api.stripe.com:443' })),
      ]`),
    ).toEqual([blocked, blocked, blocked, blocked])
  })

  it('refuses Stripe altogether when no fake is named, or the target is not loopback', async () => {
    const call = `return said(() => stripe.subscriptions.list({ customer: '${customer}' }))`
    expect(await run(call, null)).toMatchObject(blocked)
    expect(await run(call, 'https://api.stripe.com/')).toMatchObject(blocked)
  })

  it('leaves every other host alone', async () => {
    const answer = await run(`
      const response = await fetch('${root}_fake/customer?customer=cus_plain')
      const failed = await new Promise((resolve) =>
        https.request('https://127.0.0.1:1/').on('error', (e) => resolve(e.code)).end())
      return [response.status, failed]`)
    expect(answer).toEqual([200, 'ECONNREFUSED'])
  })
})
