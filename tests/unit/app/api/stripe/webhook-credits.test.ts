// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'

// What a paid renewal credits, through the route. The database is the SQL that
// would reach it (pg-proxy); tests/integration/stripe-credit.pg.test.ts runs the
// same route on Postgres.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}
const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[],
}))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      const call = { sql, params }
      proxy.calls.push(call)
      return { rows: proxy.respond(call) }
    }),
  }
})

const mocks = vi.hoisted(() => ({
  constructEvent: vi.fn(),
  retrieve: vi.fn(),
  cancel: vi.fn(),
  listLineItems: vi.fn(),
  listSessions: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}))
vi.mock('@/lib/stripe', () => ({
  stripe: {
    webhooks: { constructEvent: mocks.constructEvent },
    subscriptions: { retrieve: mocks.retrieve, cancel: mocks.cancel },
    invoices: { listLineItems: mocks.listLineItems },
    checkout: { sessions: { list: mocks.listSessions } },
  },
}))
vi.mock('@/lib/logger', () => ({ logger: { warn: mocks.warn, info: mocks.info } }))
vi.mock('@/env', () => ({
  env: {
    NEXT_PUBLIC_APP_URL: 'https://app.example.com',
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    STRIPE_PRICE_ID_STARTER: 'price_starter',
    STRIPE_PRICE_ID_GROWTH: 'price_growth',
    STRIPE_PRICE_ID_PRO: 'price_pro',
  },
}))

import { POST } from '@/app/api/stripe/webhook/route'

const CREDITS = { starter: 200, growth: 600, pro: 1500 } as const
type Line = Readonly<Record<string, unknown>>

const line = (tier: string, proration = false): Line => ({
  parent: { type: 'subscription_item_details', subscription_item_details: { proration } },
  pricing: { type: 'price_details', price_details: { price: `price_${tier}` } },
})

function renewal(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'evt_1',
    type: 'invoice.paid',
    data: {
      object: {
        id: 'in_1',
        customer: 'cus_1',
        billing_reason: 'subscription_cycle',
        parent: { subscription_details: { subscription: 'sub_1' } },
        lines: { data: [line('growth')], has_more: false },
        ...over,
      },
    },
  }
}

function deliver(event: Record<string, unknown>): Promise<Response> {
  mocks.constructEvent.mockReturnValueOnce(event)
  return POST(
    new NextRequest('http://localhost/api/stripe/webhook', {
      method: 'POST',
      body: '{}',
      headers: { 'stripe-signature': 'sig' },
    }),
  )
}

/** The amounts of the credits written, in order. */
function credited(): unknown[] {
  return proxy.calls
    .filter((call) => call.sql.startsWith('insert into "token_ledger"'))
    .map((call) => call.params.find((param) => typeof param === 'number'))
}

/** The account the invoice's customer is on. */
function linked(plan: string | null): void {
  proxy.respond = ({ sql }) =>
    sql.startsWith('select') && sql.includes('"stripe_customer_id" =') ? [['user-1', plan]] : []
}

beforeEach(() => {
  vi.clearAllMocks()
  proxy.calls = []
  mocks.retrieve.mockResolvedValue({ id: 'sub_1', metadata: {}, items: { data: [] } })
})

afterEach(() => {
  proxy.respond = () => []
})

describe('the plan a renewal invoice credits', () => {
  it.each([
    ['starter', 'pro'],
    ['pro', 'starter'],
  ] as const)('from %s to %s: the plan renewed, in any order of lines', async (from, to) => {
    linked(from)
    const lines = [line(from, true), line(to, true), line(to)]
    const orders = [
      [0, 1, 2],
      [0, 2, 1],
      [1, 0, 2],
      [1, 2, 0],
      [2, 0, 1],
      [2, 1, 0],
    ]
    for (const order of orders) {
      const data = order.map((index) => lines[index])
      expect((await deliver(renewal({ lines: { data, has_more: false } }))).status).toBe(200)
    }
    expect(credited()).toEqual(orders.map(() => CREDITS[to]))
  })

  it('two plans renewed on one invoice credit the larger one, in either order', async () => {
    linked('starter')
    const data = [line('starter'), line('growth')]
    await deliver(renewal({ lines: { data, has_more: false } }))
    await deliver(renewal({ lines: { data: data.toReversed(), has_more: false } }))
    expect(credited()).toEqual([CREDITS.growth, CREDITS.growth])
  })

  it('no renewal line: the plan the subscription is on, never a prorated one', async () => {
    linked('pro')
    mocks.retrieve.mockResolvedValue({
      metadata: {},
      items: { data: [{ price: { id: 'price_growth' } }] },
    })
    const data = [line('starter', true), line('pro', true)]
    await deliver(renewal({ lines: { data, has_more: false } }))
    expect(credited()).toEqual([CREDITS.growth])
  })

  it('a renewal line past the ones the event holds decides', async () => {
    linked('starter')
    mocks.listLineItems.mockReturnValueOnce([line('starter', true), line('pro')])
    await deliver(renewal({ lines: { data: [line('starter', true)], has_more: true } }))
    expect(credited()).toEqual([CREDITS.pro])
  })

  it('lines that cannot be read credit nothing and fail, so Stripe sends the event again', async () => {
    linked('starter')
    mocks.listLineItems.mockImplementationOnce(() => {
      throw new Error('try later')
    })
    const event = renewal({ lines: { data: [line('starter')], has_more: true } })
    await expect(deliver(event)).rejects.toThrow('try later')
    expect(credited()).toEqual([])
  })

  it('a comped account keeps the comped grant and needs no lines', async () => {
    linked('comped')
    await deliver(renewal({ lines: { data: [line('starter')], has_more: true } }))
    expect(credited()).toEqual([1500])
    expect(mocks.listLineItems).not.toHaveBeenCalled()
  })
})

describe('a renewal of a linked customer that stops half way', () => {
  beforeEach(() => {
    mocks.retrieve.mockResolvedValue({
      id: 'sub_1',
      metadata: { userId: 'user-1', site: 'https://app.example.com' },
      items: { data: [{ current_period_end: 4_102_444_800, price: { id: 'price_growth' } }] },
    })
  })

  it('credited, then the date fails: the next delivery has the same credit and writes the date', async () => {
    let failing = true
    proxy.respond = ({ sql }) => {
      if (sql.startsWith('update') && failing) throw new Error('connection lost')
      return sql.includes('"stripe_customer_id" =') ? [['user-1', 'growth']] : []
    }
    await expect(deliver(renewal())).rejects.toThrow()
    failing = false
    expect((await deliver(renewal())).status).toBe(200)
    const inserts = proxy.calls.filter(({ sql }) => sql.startsWith('insert'))
    expect(inserts).toHaveLength(2)
    expect(inserts[1]!.params).toEqual(inserts[0]!.params)
    expect(proxy.calls.at(-1)!.sql).toMatch(/^update "users"/)
  })

  it('the account goes before the credit: 200 and one line', async () => {
    proxy.respond = ({ sql }) => {
      if (sql.startsWith('insert')) throw Object.assign(new Error('refused'), { code: '23503' })
      return sql.includes('"stripe_customer_id" =') ? [['user-1', 'growth']] : []
    }
    expect((await deliver(renewal())).status).toBe(200)
    expect(mocks.warn.mock.calls.map(([fields]) => fields as unknown)).toEqual([
      { event: 'stripe_account_gone', stripeEventId: 'evt_1', subscriptionId: 'sub_1' },
    ])
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith('sub_1')
  })
})

describe('a renewal whose customer is on no account', () => {
  /** The accounts there are, by id; none has the invoice's customer. */
  function accounts(plans: Readonly<Record<string, string | null>>): void {
    proxy.respond = ({ sql, params }) => {
      if (!sql.startsWith('select') || !sql.includes('"users"."id" =')) return []
      const id = String(params[0])
      return id in plans ? [[id, plans[id]]] : []
    }
  }
  function subscription(metadata: Record<string, string>): void {
    mocks.retrieve.mockResolvedValue({
      id: 'sub_1',
      metadata,
      items: { data: [{ current_period_end: 4_102_444_800, price: { id: 'price_growth' } }] },
    })
  }
  const updates = (): Call[] => proxy.calls.filter(({ sql }) => sql.startsWith('update'))
  const insertParams = (): readonly unknown[] =>
    proxy.calls.find(({ sql }) => sql.startsWith('insert'))?.params ?? []

  beforeEach(() => {
    mocks.listSessions.mockResolvedValue({ data: [] })
  })

  it("credits the person in the subscription's metadata and changes nothing else on them", async () => {
    accounts({ 'user-2': null })
    subscription({ userId: 'user-2' })
    expect((await deliver(renewal())).status).toBe(200)
    expect(credited()).toEqual([CREDITS.growth])
    expect(insertParams()).toContain('user-2')
    expect(updates()).toEqual([])
    expect(mocks.listSessions).not.toHaveBeenCalled()
    expect(mocks.warn).not.toHaveBeenCalled()
  })

  it('credits the person of the checkout session that made the subscription', async () => {
    accounts({ 'user-3': 'starter' })
    subscription({})
    mocks.listSessions.mockResolvedValue({ data: [{ client_reference_id: 'user-3' }] })
    expect((await deliver(renewal())).status).toBe(200)
    expect(mocks.listSessions).toHaveBeenCalledExactlyOnceWith({ subscription: 'sub_1' })
    expect(credited()).toEqual([CREDITS.growth])
    expect(insertParams()).toContain('user-3')
    expect(updates()).toEqual([])
  })

  it('a comped person keeps the comped grant', async () => {
    accounts({ 'user-2': 'comped' })
    subscription({ userId: 'user-2' })
    await deliver(renewal())
    expect(credited()).toEqual([1500])
    expect(updates()).toEqual([])
  })

  it('a price nobody here knows: their own plan is of another subscription, no credit', async () => {
    accounts({ 'user-2': 'pro' })
    mocks.retrieve.mockResolvedValue({
      id: 'sub_1',
      metadata: { userId: 'user-2' },
      items: { data: [{ price: { id: 'price_other' } }] },
    })
    const lines = { data: [{ ...line('growth'), pricing: null }], has_more: false }
    expect((await deliver(renewal({ lines }))).status).toBe(200)
    expect(credited()).toEqual([])
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      { event: 'stripe_unknown_plan', plan: null, stripeEventId: 'evt_1' },
      expect.any(String),
    )
  })

  it.each([
    ['metadata', 'stripe_account_gone', ['sub_1']],
    ['session', 'stripe_subscription_kept', []],
  ])(
    'an id (%s) whose account no longer exists: 200, one line (%s), no credit',
    async (source, line, ended) => {
      accounts({ 'user-3': 'pro' })
      subscription(
        source === 'metadata' ? { userId: 'user-gone', site: 'https://app.example.com' } : {},
      )
      const reference = source === 'metadata' ? 'user-3' : 'user-gone'
      mocks.listSessions.mockResolvedValue({ data: [{ client_reference_id: reference }] })
      expect((await deliver(renewal())).status).toBe(200)
      expect(credited()).toEqual([])
      expect(mocks.warn.mock.calls.map(([fields]) => fields as unknown)).toEqual([
        expect.objectContaining({ event: line, stripeEventId: 'evt_1', subscriptionId: 'sub_1' }),
      ])
      expect(mocks.cancel.mock.calls).toEqual(ended.map((id) => [id]))
    },
  )

  it.each([
    ['no session', []],
    ['a session with no reference', [{ client_reference_id: null }]],
  ])('no user id anywhere (%s): 200 and the no-account warning', async (_label, data) => {
    accounts({ 'user-2': 'pro' })
    subscription({})
    mocks.listSessions.mockResolvedValue({ data })
    expect((await deliver(renewal())).status).toBe(200)
    expect(credited()).toEqual([])
    expect(mocks.warn.mock.calls.map(([fields]) => fields as unknown)).toEqual([
      { event: 'stripe_invoice_no_account', stripeEventId: 'evt_1' },
    ])
  })

  it('an invoice with no subscription: 200 and the no-account warning, nothing read', async () => {
    accounts({})
    expect((await deliver(renewal({ parent: null }))).status).toBe(200)
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith(
      { event: 'stripe_invoice_no_account', stripeEventId: 'evt_1' },
      expect.any(String),
    )
    expect(mocks.retrieve).not.toHaveBeenCalled()
    expect(mocks.listSessions).not.toHaveBeenCalled()
  })

  it.each([
    ['the subscription', () => mocks.retrieve.mockRejectedValue(new Error('try later'))],
    ['the session', () => mocks.listSessions.mockRejectedValue(new Error('try later'))],
  ])('%s cannot be read: the delivery fails, so Stripe sends it again', async (_label, fail) => {
    accounts({ 'user-2': 'pro' })
    subscription({})
    fail()
    await expect(deliver(renewal())).rejects.toThrow('try later')
    expect(credited()).toEqual([])
  })

  it('the account cannot be read: the delivery fails', async () => {
    subscription({ userId: 'user-2' })
    proxy.respond = ({ sql }) => {
      if (sql.includes('"users"."id" =')) throw new Error('connection lost')
      return []
    }
    await expect(deliver(renewal())).rejects.toThrow()
    expect(credited()).toEqual([])
  })

  it.each([
    ['is gone by the time of the credit: 200 and one line', '23503', 200],
    ['cannot be credited for another reason: the delivery fails', '57014', undefined],
  ])('an account that %s', async (_label, code, status) => {
    subscription({ userId: 'user-2', site: 'https://app.example.com' })
    let there = true
    proxy.respond = ({ sql }) => {
      if (sql.startsWith('insert')) {
        there = false
        throw Object.assign(new Error('refused'), { code })
      }
      return there && sql.includes('"users"."id" =') ? [['user-2', 'pro']] : []
    }
    const answer = deliver(renewal())
    if (status === undefined) {
      await expect(answer).rejects.toThrow()
      expect(mocks.warn).not.toHaveBeenCalled()
      return
    }
    expect((await answer).status).toBe(status)
    expect(mocks.warn.mock.calls.map(([fields]) => fields as unknown)).toEqual([
      { event: 'stripe_account_gone', stripeEventId: 'evt_1', subscriptionId: 'sub_1' },
    ])
    expect(mocks.cancel).toHaveBeenCalledExactlyOnceWith('sub_1')
  })
})
