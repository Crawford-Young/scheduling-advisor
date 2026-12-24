// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import type Stripe from 'stripe'
import { FakeApiError, FakeStripe, type FakeSubscription } from '../../../../mocks/fake-stripe'

// Events that name a person whose account no longer exists, through the route: a
// subscription ends only when Stripe says it was sold here, to a user id that has
// no account now.
// Stripe is the fake with state; the database is the users that `people` holds,
// and it refuses a credit for anyone else, as the foreign key does.

type Row = Record<string, unknown>
type Answer = (sql: string, params: readonly unknown[]) => unknown[][]
const proxy = vi.hoisted(() => ({ answer: undefined as unknown as Answer }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => ({ rows: proxy.answer(sql, params) })),
  }
})

const holder = vi.hoisted(() => ({ client: undefined as unknown as Stripe }))
vi.mock('@/lib/stripe', () => ({
  get stripe() {
    return holder.client
  },
}))

const log = vi.hoisted(() => ({ warn: vi.fn(), info: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: log }))
vi.mock('@/env', () => ({
  env: {
    NEXT_PUBLIC_APP_URL: 'https://app.example.com/',
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    STRIPE_PRICE_ID_STARTER: 'price_starter',
    STRIPE_PRICE_ID_GROWTH: 'price_growth',
    STRIPE_PRICE_ID_PRO: 'price_pro',
  },
}))

import { POST } from '@/app/api/stripe/webhook/route'

const ME = 'user-live'
const GONE = 'user-gone'
const EMAIL = 'person@example.com'
const SITE = 'https://app.example.com'

let fake: FakeStripe
let people: Map<string, Row>
let credits: number[]
/** Runs right before a credit is written. */
let beforeCredit: () => void

function answer(sql: string, params: readonly unknown[]): unknown[][] {
  if (sql.startsWith('insert into "token_ledger"')) {
    beforeCredit()
    if (!params.some((param) => people.has(String(param)))) {
      throw Object.assign(new Error('refused'), { code: '23503' })
    }
    credits.push(params.find((param) => typeof param === 'number')!)
    return []
  }
  if (!sql.startsWith('select')) return []
  const [head, where] = sql.split(' where ')
  const [, column] = /"users"\."(\w+)" = \$1/.exec(where!)!
  const row = [...people.values()].find((person) => person[column!] === params[0])
  if (!row) return []
  return [[...head!.split(' from ')[0]!.matchAll(/"(\w+)"/g)].map(([, name]) => row[name!])]
}

function addPerson(id: string, customer: string | null = null): void {
  people.set(id, { id, email: EMAIL, plan: 'pro', stripe_customer_id: customer })
}

beforeEach(() => {
  vi.clearAllMocks()
  fake = new FakeStripe()
  vi.spyOn(fake.client.webhooks, 'constructEvent').mockImplementation(
    (body) => JSON.parse(String(body)) as Stripe.Event,
  )
  holder.client = fake.client
  proxy.answer = answer
  people = new Map()
  credits = []
  beforeCredit = () => undefined
  addPerson(ME)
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

/** What a checkout here writes on the subscription it sells to `userId`. */
const soldTo = (userId: string): Partial<FakeSubscription> => ({ metadata: { userId, site: SITE } })

/** A subscription at a customer that no account has. */
function subscription(over: Partial<FakeSubscription> = {}): FakeSubscription {
  return fake.addSubscription(fake.addCustomer(EMAIL), 'active', over)
}

function checkout(sub: FakeSubscription, userId: string | null, over: object = {}): object {
  return {
    id: 'cs_paid',
    client_reference_id: userId,
    customer: sub.customer,
    customer_details: { email: EMAIL },
    mode: 'subscription',
    payment_status: 'paid',
    subscription: sub.id,
    metadata: { tier: 'pro' },
    ...over,
  }
}

function pack(userId: string | null): object {
  return {
    id: 'cs_pack',
    client_reference_id: userId,
    customer: null,
    customer_details: { email: EMAIL },
    mode: 'payment',
    payment_status: 'paid',
    subscription: null,
    metadata: { pack: 'medium', credits: '300' },
  }
}

function renewal(sub: FakeSubscription): object {
  return {
    id: 'in_1',
    customer: sub.customer,
    customer_email: EMAIL,
    billing_reason: 'subscription_cycle',
    parent: { subscription_details: { subscription: sub.id } },
    lines: { data: [], has_more: false },
  }
}

const cancels = (): string[] =>
  fake.calls.filter(({ method }) => method === 'DELETE').map(({ path }) => path)
const warnings = (): unknown[] => log.warn.mock.calls.map(([fields]) => fields as unknown)
const goneLine = (subscriptionId: string | null): object => ({
  event: 'stripe_account_gone',
  stripeEventId: 'evt_1',
  subscriptionId,
})

const keptLine = (subscriptionId: string, reason: string): object => ({
  event: 'stripe_subscription_kept',
  reason,
  stripeEventId: 'evt_1',
  subscriptionId,
})

/** The subscription goes on, nothing was credited, and one line says why. */
function expectKept(sub: FakeSubscription, reason: string): void {
  expect(sub.status).toBe('active')
  expect(cancels()).toEqual([])
  expect(credits).toEqual([])
  expect(warnings()).toEqual([keptLine(sub.id, reason)])
  expect(JSON.stringify(log.warn.mock.calls)).not.toContain(EMAIL)
}

/** The subscription has ended, nothing was credited, and one line says so. */
function expectEnded(sub: FakeSubscription): void {
  expect(sub.status).toBe('canceled')
  expect(credits).toEqual([])
  expect(warnings()).toEqual([goneLine(sub.id)])
  expect(JSON.stringify(log.warn.mock.calls)).not.toContain(EMAIL)
}

function refuseCancel(): void {
  fake.before = ({ method }) => {
    if (method !== 'DELETE') return
    throw new FakeApiError(500, { type: 'api_error', message: 'Stripe is down' })
  }
}

function failUserReads(): void {
  proxy.answer = (sql, params) => {
    if (sql.includes('"users"."id" =')) throw new Error('connection lost')
    return answer(sql, params)
  }
}

type Delivery = (sub: FakeSubscription) => Promise<Response>
const EVENTS: readonly (readonly [string, Delivery])[] = [
  ['checkout', (sub) => deliver('checkout.session.completed', checkout(sub, GONE))],
  ['renewal', (sub) => deliver('invoice.paid', renewal(sub))],
  ['subscription change', (sub) => deliver('customer.subscription.updated', sub)],
]

describe.each(EVENTS)('a %s of a person who is gone', (_name, send) => {
  const theirs = (): FakeSubscription => subscription(soldTo(GONE))

  it('ends the subscription', async () => {
    const sub = theirs()
    expect((await send(sub)).status).toBe(200)
    expectEnded(sub)
    expect(cancels()).toEqual([`subscriptions/${sub.id}`])
  })

  it('fails when Stripe refuses, and the next delivery ends it', async () => {
    const sub = theirs()
    refuseCancel()
    await expect(send(sub)).rejects.toThrow('Stripe is down')
    expect(sub.status).toBe('active')
    expect(log.warn).not.toHaveBeenCalled()
    fake.before = () => undefined
    expect((await send(sub)).status).toBe(200)
    expectEnded(sub)
  })

  it('answers 200 when the cancel took effect and only its answer was lost', async () => {
    const sub = theirs()
    fake.after = ({ method }) => {
      if (method === 'DELETE') throw new Error('connection lost')
    }
    expect((await send(sub)).status).toBe(200)
    expectEnded(sub)
  })

  it('answers 200 when an earlier delivery has ended it', async () => {
    const sub = theirs()
    const copy = { ...sub }
    sub.status = 'canceled'
    expect((await send(copy)).status).toBe(200)
    expectEnded(sub)
  })

  it.each([
    ['no marker', { userId: GONE }, 'other_site'],
    ["another site's marker", { userId: GONE, site: 'https://other.example.com' }, 'other_site'],
    ['a marker that is no address', { userId: GONE, site: 'app.example.com' }, 'other_site'],
    ['no user id', { site: SITE }, 'no_user_id'],
  ])('keeps a subscription with %s', async (_label, metadata: Record<string, string>, reason) => {
    const sub = subscription({ metadata })
    // The checkout of it names the person who is gone; that alone is not enough.
    fake.addSession({ client_reference_id: GONE, subscription: sub.id, status: 'complete' })
    expect((await send(sub)).status).toBe(200)
    expectKept(sub, reason)
  })

  it('fails and ends nothing when the subscription cannot be read', async () => {
    const sub = theirs()
    fake.before = ({ path }) => {
      if (path !== `subscriptions/${sub.id}`) return
      throw new FakeApiError(500, { type: 'api_error', message: 'Stripe is down' })
    }
    await expect(send(sub)).rejects.toThrow('Stripe is down')
    expect(sub.status).toBe('active')
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('fails and ends nothing when the account cannot be read', async () => {
    const sub = theirs()
    failUserReads()
    await expect(send(sub)).rejects.toThrow()
    expect(cancels()).toEqual([])
    expect(log.warn).not.toHaveBeenCalled()
  })
})

describe('a completed checkout', () => {
  it.each([
    ['with an unknown tier', { metadata: { tier: 'x' } }],
    ['with no metadata', { metadata: null }],
    ['not paid yet', { payment_status: 'unpaid' }],
  ])('of a person who is gone, %s: ends the subscription', async (_label, over) => {
    const sub = subscription(soldTo(GONE))
    const response = await deliver('checkout.session.completed', checkout(sub, GONE, over))
    expect(response.status).toBe(200)
    expectEnded(sub)
  })

  it('that names a person who is gone keeps the subscription of a live person', async () => {
    const sub = subscription(soldTo(ME))
    expect((await deliver('checkout.session.completed', checkout(sub, GONE))).status).toBe(200)
    expect(cancels()).toEqual([])
    expect(log.info).toHaveBeenCalledExactlyOnceWith(
      keptLine(sub.id, 'account_exists'),
      expect.any(String),
    )
  })

  it('of a one-off purchase of a person who is gone: one line, Stripe is not asked', async () => {
    expect((await deliver('checkout.session.completed', pack(GONE))).status).toBe(200)
    expect(fake.calls).toEqual([])
    expect(credits).toEqual([])
    expect(warnings()).toEqual([goneLine(null)])
  })

  it('with no user id warns and ends nothing', async () => {
    const sub = subscription(soldTo(GONE))
    expect((await deliver('checkout.session.completed', checkout(sub, null))).status).toBe(200)
    expect(fake.calls).toEqual([])
    expect(warnings()).toEqual([{ event: 'stripe_checkout_no_account', stripeEventId: 'evt_1' }])
  })

  it('of a live person ends nothing', async () => {
    await deliver('checkout.session.completed', checkout(subscription(), ME))
    await deliver('checkout.session.completed', pack(ME))
    expect(credits).toEqual([1500, 300])
    expect(cancels()).toEqual([])
    expect(log.warn).not.toHaveBeenCalled()
  })

  it('whose person goes right before the credit ends the subscription', async () => {
    const sub = subscription(soldTo(ME))
    beforeCredit = () => people.delete(ME)
    expect((await deliver('checkout.session.completed', checkout(sub, ME))).status).toBe(200)
    expectEnded(sub)
  })

  it('of a one-off purchase whose person goes right before the credit: one line', async () => {
    beforeCredit = () => people.delete(ME)
    expect((await deliver('checkout.session.completed', pack(ME))).status).toBe(200)
    expect(fake.calls).toEqual([])
    expect(warnings()).toEqual([goneLine(null)])
  })
})

describe('a renewal', () => {
  it('of a linked customer whose person goes right before the credit ends it', async () => {
    const sub = subscription(soldTo('user-linked'))
    addPerson('user-linked', sub.customer)
    beforeCredit = () => people.delete('user-linked')
    expect((await deliver('invoice.paid', renewal(sub))).status).toBe(200)
    expectEnded(sub)
  })

  it('of a live person at a customer on no account ends nothing', async () => {
    const sub = subscription(soldTo(ME))
    expect((await deliver('invoice.paid', renewal(sub))).status).toBe(200)
    expect(credits).toEqual([1500])
    expect(cancels()).toEqual([])
  })

  it('with no user id anywhere ends nothing', async () => {
    const sub = subscription()
    expect((await deliver('invoice.paid', renewal(sub))).status).toBe(200)
    expect(cancels()).toEqual([])
    expect(warnings()).toEqual([{ event: 'stripe_invoice_no_account', stripeEventId: 'evt_1' }])
  })
})

describe('a credit that is refused', () => {
  const cases: readonly (readonly [string, Delivery])[] = [
    ['subscription', (sub) => deliver('checkout.session.completed', checkout(sub, ME))],
    ['one-off purchase', () => deliver('checkout.session.completed', pack(ME))],
    ['renewal', (sub) => deliver('invoice.paid', renewal(sub))],
  ]

  it.each(cases)('%s: fails while the person is still there', async (_name, send) => {
    const sub = subscription(soldTo(ME))
    beforeCredit = () => {
      throw Object.assign(new Error('refused'), { code: '23503' })
    }
    await expect(send(sub)).rejects.toThrow()
    expect(cancels()).toEqual([])
    expect(log.warn).not.toHaveBeenCalled()
  })

  it.each(cases)('%s: fails when the account cannot be looked up again', async (_name, send) => {
    const sub = subscription(soldTo(ME))
    beforeCredit = () => {
      people.delete(ME)
      failUserReads()
    }
    await expect(send(sub)).rejects.toThrow()
    expect(cancels()).toEqual([])
  })

  it.each(cases)('%s: fails for any other reason, even if the person is gone', async (_n, send) => {
    const sub = subscription(soldTo(ME))
    beforeCredit = () => {
      people.delete(ME)
      throw Object.assign(new Error('too slow'), { code: '57014' })
    }
    await expect(send(sub)).rejects.toThrow()
    expect(cancels()).toEqual([])
  })
})

describe('a subscription event whose customer is on no account', () => {
  it.each(['trialing', 'past_due', 'unpaid', 'paused', 'incomplete'])(
    'ends one that is %s when the person is gone',
    async (status) => {
      const sub = subscription({ status, ...soldTo(GONE) })
      expect((await deliver('customer.subscription.updated', sub)).status).toBe(200)
      expectEnded(sub)
    },
  )

  it('reads the marker from Stripe, never from the event', async () => {
    const sub = subscription({ metadata: { userId: GONE } })
    const copy = { ...sub, ...soldTo(GONE) }
    expect((await deliver('customer.subscription.updated', copy)).status).toBe(200)
    expectKept(sub, 'other_site')
  })

  it.each(['canceled', 'incomplete_expired'])(
    'asks nothing about one that is %s',
    async (status) => {
      const sub = subscription({ status, ...soldTo(GONE) })
      await deliver('customer.subscription.updated', sub)
      await deliver('customer.subscription.deleted', sub)
      expect(fake.calls).toEqual([])
      expect(log.warn).not.toHaveBeenCalled()
    },
  )

  it('leaves the one of a live person alone', async () => {
    const sub = subscription(soldTo(ME))
    expect((await deliver('customer.subscription.updated', sub)).status).toBe(200)
    expect(cancels()).toEqual([])
    expect(log.warn).not.toHaveBeenCalled()
    expect(log.info).toHaveBeenCalledExactlyOnceWith(
      keptLine(sub.id, 'account_exists'),
      expect.any(String),
    )
  })
})
