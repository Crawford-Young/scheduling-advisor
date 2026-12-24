import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// One credit per payment, on a real Postgres: signed events through the
// webhook's own route, over the neon-http driver (docs/agents/testing-and-qa.md,
// "Postgres integration tests"). Only Stripe's own answers are played.

vi.mock('server-only', () => ({}))

const stripeCalls = vi.hoisted(() => ({
  retrieve: vi.fn(),
  cancel: vi.fn(),
  sessions: vi.fn(),
}))
vi.mock('@/lib/stripe', async () => {
  const { default: Stripe } = await import('stripe')
  return {
    stripe: {
      webhooks: new Stripe('sk_test_integration').webhooks,
      subscriptions: { retrieve: stripeCalls.retrieve, cancel: stripeCalls.cancel },
      checkout: { sessions: { list: stripeCalls.sessions } },
    },
  }
})

import { eq } from 'drizzle-orm'
import { NextRequest } from 'next/server'
import { POST } from '@/app/api/stripe/webhook/route'
import { db } from '@/db'
import { tokenLedger, users } from '@/db/schema'
import { env } from '@/env'
import { stripe } from '@/lib/stripe'
import { stripeEventLedgerId } from '@/lib/stripe-ledger-id'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const PERSON = 'stripe-credit-person'
const CUSTOMER = 'cus_linked'
const SOLD_HERE = { userId: PERSON, site: env.NEXT_PUBLIC_APP_URL }
const AT_ONCE = 20
const OK = 200
const DAY_S = 86_400
const GROWTH = 600
const PACK = 300
const NEXT_PERIOD_END = Math.floor(Date.now() / 1000) + 30 * DAY_S

type Event = Readonly<{ id: string; type: string; data: { object: Record<string, unknown> } }>

function renewal(eventId: string, invoiceId: string, customer = CUSTOMER): Event {
  return {
    id: eventId,
    type: 'invoice.paid',
    data: {
      object: {
        id: invoiceId,
        customer,
        billing_reason: 'subscription_cycle',
        parent: { subscription_details: { subscription: 'sub_1' } },
        lines: {
          data: [
            {
              parent: {
                type: 'subscription_item_details',
                subscription_item_details: { proration: false },
              },
              pricing: { price_details: { price: env.STRIPE_PRICE_ID_GROWTH } },
            },
          ],
          has_more: false,
        },
      },
    },
  }
}

function pack(eventId: string, sessionId: string): Event {
  return {
    id: eventId,
    type: 'checkout.session.completed',
    data: {
      object: {
        id: sessionId,
        mode: 'payment',
        client_reference_id: PERSON,
        customer: null,
        payment_status: 'paid',
        metadata: { pack: 'medium', credits: String(PACK) },
      },
    },
  }
}

function deliver(event: Event): Promise<Response> {
  const payload = JSON.stringify(event)
  const signature = stripe.webhooks.generateTestHeaderString({
    payload,
    secret: env.STRIPE_WEBHOOK_SECRET,
  })
  return POST(
    new NextRequest('http://localhost/api/stripe/webhook', {
      method: 'POST',
      body: payload,
      headers: { 'stripe-signature': signature },
    }),
  )
}

async function credits(): Promise<number[]> {
  const rows = await db.select({ amount: tokenLedger.amount }).from(tokenLedger)
  return rows.map((row) => row.amount)
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  await db.delete(users).where(eq(users.id, PERSON))
  await db.insert(users).values({
    id: PERSON,
    email: 'stripe-credit@example.com',
    plan: 'growth',
    stripeCustomerId: CUSTOMER,
  })
  stripeCalls.retrieve.mockReset().mockResolvedValue({
    id: 'sub_1',
    metadata: {},
    items: { data: [{ current_period_end: NEXT_PERIOD_END }] },
  })
  stripeCalls.sessions.mockReset().mockResolvedValue({ data: [] })
  stripeCalls.cancel.mockReset().mockResolvedValue({ id: 'sub_1', status: 'canceled' })
})

afterEach(() => restoreFetch())

describe('one credit per payment on Postgres', () => {
  it.each([
    ['a renewal', renewal, GROWTH],
    ['a pack', pack, PACK],
  ] as const)('%s: one row, whatever event tells of it', async (_label, make, amount) => {
    expect((await deliver(make('evt_a', 'obj_1'))).status).toBe(OK)
    expect((await deliver(make('evt_a', 'obj_1'))).status).toBe(OK)
    expect((await deliver(make('evt_b', 'obj_1'))).status).toBe(OK)
    expect(await db.select().from(tokenLedger)).toEqual([
      {
        id: expect.any(String),
        userId: PERSON,
        type: make === pack ? 'purchase' : 'monthly_grant',
        amount,
        createdAt: expect.any(Date),
      },
    ])
    await deliver(make('evt_c', 'obj_2'))
    expect(await credits()).toEqual([amount, amount])
  })

  it.each([
    ['a renewal', renewal],
    ['a pack', pack],
  ] as const)(
    '%s credited under its event id, resent: credits nothing more',
    async (_label, make) => {
      const amount = 7
      await db.insert(tokenLedger).values({
        id: stripeEventLedgerId('evt_before'),
        userId: PERSON,
        type: 'monthly_grant',
        amount,
      })
      expect((await deliver(make('evt_before', 'obj_1'))).status).toBe(OK)
      expect(await credits()).toEqual([amount])
    },
  )

  it('one event many times at once, and a second event for the same invoice: one row', async () => {
    const answers = await Promise.all(
      Array.from({ length: AT_ONCE }, (_, i) =>
        deliver(renewal(i % 2 === 0 ? 'evt_a' : 'evt_b', 'in_1')),
      ),
    )
    expect(answers.map((answer) => answer.status)).toEqual(answers.map(() => OK))
    expect(await credits()).toEqual([GROWTH])
  })
})

describe('a renewal whose customer is on no account, on Postgres', () => {
  const unlinked = renewal('evt_a', 'in_1', 'cus_elsewhere')

  beforeEach(() => {
    stripeCalls.sessions.mockResolvedValue({ data: [{ client_reference_id: PERSON }] })
  })

  it('credits the person and leaves their account as it was', async () => {
    const before = await db.select().from(users).where(eq(users.id, PERSON))
    expect((await deliver(unlinked)).status).toBe(OK)
    expect(await credits()).toEqual([GROWTH])
    expect(await db.select().from(users).where(eq(users.id, PERSON))).toEqual(before)
    expect(stripeCalls.cancel).not.toHaveBeenCalled()
  })

  it('an account deleted just before the credit: 200, no row, the subscription ends', async () => {
    stripeCalls.retrieve.mockResolvedValue({
      id: 'sub_1',
      metadata: SOLD_HERE,
      items: { data: [{ current_period_end: NEXT_PERIOD_END }] },
    })
    const ran = justBefore('insert into "token_ledger"', () =>
      db.delete(users).where(eq(users.id, PERSON)),
    )
    expect((await deliver(unlinked)).status).toBe(OK)
    expect(ran()).toBe(true)
    expect(await credits()).toEqual([])
    expect(stripeCalls.cancel).toHaveBeenCalledExactlyOnceWith('sub_1')
  })
})

describe('a checkout whose account is deleted just before the credit, on Postgres', () => {
  const subscription: Event = {
    ...pack('evt_a', 'cs_1'),
    data: {
      object: {
        ...pack('evt_a', 'cs_1').data.object,
        mode: 'subscription',
        subscription: 'sub_1',
        metadata: { tier: 'growth' },
      },
    },
  }

  it.each([
    ['a subscription: it ends', subscription, ['sub_1']],
    ['a pack: nothing to end', pack('evt_a', 'cs_1'), []],
  ])('%s, 200, no row', async (_label, event, ended) => {
    stripeCalls.retrieve.mockResolvedValue({
      id: 'sub_1',
      status: 'active',
      customer: CUSTOMER,
      created: 1,
      metadata: SOLD_HERE,
      items: { data: [{ current_period_end: NEXT_PERIOD_END }] },
    })
    const ran = justBefore('insert into "token_ledger"', () =>
      db.delete(users).where(eq(users.id, PERSON)),
    )
    expect((await deliver(event)).status).toBe(OK)
    expect(ran()).toBe(true)
    expect(await credits()).toEqual([])
    expect(stripeCalls.cancel.mock.calls).toEqual(ended.map((id) => [id]))
  })
})
