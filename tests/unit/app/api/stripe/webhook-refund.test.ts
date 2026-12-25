// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import type Stripe from 'stripe'
import { stripeObjectLedgerId, stripeRefundLedgerId } from '@/lib/stripe-ledger-id'
import { FakeApiError, FakeStripe } from '../../../../mocks/fake-stripe'

// Which credit a returned payment takes back, through the route. Stripe is the
// fake with state; the database holds the credits in `ledger` and records what
// is written. What the write does to a balance is held on Postgres by
// tests/integration/stripe-refund.pg.test.ts.

const store = vi.hoisted(() => ({
  ledger: new Set<string>(),
  written: [] as { sql: string; params: readonly unknown[] }[],
  down: false,
}))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    if (store.down) throw new Error('database down')
    if (sql.startsWith('insert') || sql.endsWith('for update')) {
      store.written.push({ sql, params })
      return { rows: [] }
    }
    return { rows: params.filter((id) => store.ledger.has(String(id))).map((id) => [id, 'me']) }
  })
  return { db: Object.assign(db, { batch: (queries: Promise<unknown>[]) => Promise.all(queries) }) }
})

const holder = vi.hoisted(() => ({ client: undefined as unknown as Stripe }))
vi.mock('@/lib/stripe', () => ({
  get stripe() {
    return holder.client
  },
}))

const log = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: log }))
vi.mock('@/env', () => ({ env: { STRIPE_WEBHOOK_SECRET: 'whsec_test' } }))

import { POST } from '@/app/api/stripe/webhook/route'

const OK = 200
const UNAVAILABLE = 500
const INTENT = 'pi_1'
const REFUNDED = { payment_intent: INTENT, refunded: true }

let fake: FakeStripe

beforeEach(() => {
  vi.clearAllMocks()
  store.ledger.clear()
  store.written.length = 0
  store.down = false
  fake = new FakeStripe()
  vi.spyOn(fake.client.webhooks, 'constructEvent').mockImplementation(
    (body) => JSON.parse(String(body)) as Stripe.Event,
  )
  holder.client = fake.client
})

function deliver(type: string, object: object): Promise<Response> {
  return POST(
    new NextRequest('http://localhost/api/stripe/webhook', {
      method: 'POST',
      body: JSON.stringify({ id: 'evt_1', type, data: { object } }),
      headers: { 'stripe-signature': 'sig' },
    }),
  )
}

/** A pack paid with INTENT, and the ledger id of its credit. */
function soldPack(): string {
  const { id } = fake.addSession({ mode: 'payment', payment_intent: INTENT })
  const credit = stripeObjectLedgerId('checkout.session.completed', id)
  store.ledger.add(credit)
  return credit
}

/** The credits taken back, in the order they were: each a lock, then one insert. */
function expectTaken(credits: readonly string[]): void {
  expect(store.written.map(({ sql }) => sql.slice(0, 6))).toEqual(
    credits.flatMap(() => ['select', 'insert']),
  )
  const inserts = store.written.filter(({ sql }) => sql.startsWith('insert'))
  expect(inserts.map(({ params }) => params)).toEqual(
    credits.map((credit) => [stripeRefundLedgerId(credit), 'me', credit]),
  )
}

const none = { event: 'stripe_refund_no_credit', stripeEventId: 'evt_1' }

describe('a payment that went back', () => {
  it.each([
    ['a full refund', 'charge.refunded', REFUNDED],
    ['a lost dispute', 'charge.dispute.closed', { payment_intent: INTENT, status: 'lost' }],
    ['a payment sent whole', 'charge.refunded', { payment_intent: { id: INTENT }, refunded: true }],
  ])('%s takes back the credit of its pack', async (_label, type, object) => {
    const credit = soldPack()
    fake.addSession({ mode: 'payment', payment_intent: 'pi_other' })
    expect((await deliver(type, object)).status).toBe(OK)
    expectTaken([credit])
    expect(log.warn).not.toHaveBeenCalled()
  })

  it.each([
    ['a refund of a part', 'charge.refunded', { payment_intent: INTENT, refunded: false }],
    ['a dispute won', 'charge.dispute.closed', { payment_intent: INTENT, status: 'won' }],
    [
      'an inquiry closed',
      'charge.dispute.closed',
      { payment_intent: INTENT, status: 'warning_closed' },
    ],
    ['a dispute opened', 'charge.dispute.created', { payment_intent: INTENT, status: 'lost' }],
  ])('%s takes nothing and asks Stripe nothing', async (_label, type, object) => {
    soldPack()
    expect((await deliver(type, object)).status).toBe(OK)
    expectTaken([])
    expect(fake.calls).toEqual([])
  })

  it('a renewal: the credit of its invoice', async () => {
    const credit = stripeObjectLedgerId('invoice.paid', 'in_2')
    store.ledger.add(credit)
    fake.addInvoicePayment(INTENT, { id: 'in_2', billing_reason: 'subscription_cycle' })
    await deliver('charge.refunded', REFUNDED)
    expectTaken([credit])
  })

  it("a subscription's first invoice: the credit of the checkout that sold it", async () => {
    const { id } = fake.addSession({ subscription: 'sub_1' })
    fake.addSession({ subscription: 'sub_2' })
    const credit = stripeObjectLedgerId('checkout.session.completed', id)
    store.ledger.add(credit)
    fake.addInvoicePayment(INTENT, {
      id: 'in_1',
      billing_reason: 'subscription_create',
      parent: { subscription_details: { subscription: 'sub_1' } },
    })
    await deliver('charge.refunded', REFUNDED)
    expectTaken([credit])
  })

  it.each([
    ['a first invoice of no subscription', { id: 'in_1', billing_reason: 'subscription_create' }],
    ['a plan change', { id: 'in_1', billing_reason: 'subscription_update' }],
    ['a deleted invoice', { id: 'in_1', deleted: true }],
  ])('%s credited nothing: nothing is taken, one warning, 200', async (_label, invoice) => {
    fake.addInvoicePayment(INTENT, invoice)
    expect((await deliver('charge.refunded', REFUNDED)).status).toBe(OK)
    expectTaken([])
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(none, expect.any(String))
  })

  it('a charge with no payment intent: nothing is taken, one warning, 200', async () => {
    const response = await deliver('charge.refunded', { payment_intent: null, refunded: true })
    expect(response.status).toBe(OK)
    expectTaken([])
    expect(fake.calls).toEqual([])
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(none, expect.any(String))
  })

  it.each(['checkout/sessions', 'invoice_payments'])(
    'fails when Stripe cannot list %s, so the event comes again',
    async (path) => {
      soldPack()
      fake.before = (call) => {
        if (call.path === path) {
          throw new FakeApiError(UNAVAILABLE, { type: 'api_error', message: 'down' })
        }
      }
      await expect(deliver('charge.refunded', REFUNDED)).rejects.toThrow('down')
      expectTaken([])
    },
  )

  it('fails when Stripe sends the invoice as its id only, so the event comes again', async () => {
    vi.spyOn(fake.client.invoicePayments, 'list').mockResolvedValue({
      data: [{ invoice: 'in_1' }],
    } as never)
    await expect(deliver('charge.refunded', REFUNDED)).rejects.toThrow('unexpanded')
    expectTaken([])
  })

  it('a payment that settled two invoices: the credit of each', async () => {
    const invoices = ['in_2', 'in_3']
    for (const id of invoices) {
      fake.addInvoicePayment(INTENT, { id, billing_reason: 'subscription_cycle' })
      store.ledger.add(stripeObjectLedgerId('invoice.paid', id))
    }
    await deliver('charge.refunded', REFUNDED)
    // Stripe lists the newest first.
    expectTaken(invoices.toReversed().map((id) => stripeObjectLedgerId('invoice.paid', id)))
  })

  it('fails when the ledger cannot be read, so the event comes again', async () => {
    soldPack()
    store.down = true
    await expect(deliver('charge.refunded', REFUNDED)).rejects.toThrow()
  })
})
