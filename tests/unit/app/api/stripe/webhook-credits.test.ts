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
  listLineItems: vi.fn(),
  warn: vi.fn(),
  info: vi.fn(),
}))
vi.mock('@/lib/stripe', () => ({
  stripe: {
    webhooks: { constructEvent: mocks.constructEvent },
    subscriptions: { retrieve: mocks.retrieve },
    invoices: { listLineItems: mocks.listLineItems },
  },
}))
vi.mock('@/lib/logger', () => ({ logger: { warn: mocks.warn, info: mocks.info } }))
vi.mock('@/env', () => ({
  env: {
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
