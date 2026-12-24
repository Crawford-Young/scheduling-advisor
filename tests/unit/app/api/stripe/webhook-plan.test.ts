// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextRequest } from 'next/server'
import type Stripe from 'stripe'
import {
  FakeApiError,
  FakeStripe,
  itemsOn,
  type FakeSubscription,
} from '../../../../mocks/fake-stripe'
import { Interleaver } from '../../../../mocks/interleave'

// Which plan an account ends up with, through the route, for every order the
// events and the changes at Stripe can come in. Stripe is the fake with state;
// the database is one users row that the SQL sent to it really reads and writes.

type Row = Record<string, unknown>
type Answer = (sql: string, params: readonly unknown[]) => Promise<unknown[][]>
const proxy = vi.hoisted(() => ({ answer: undefined as unknown as Answer }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => ({
      rows: await proxy.answer(sql, params),
    })),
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
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    STRIPE_PRICE_ID_STARTER: 'price_starter',
    STRIPE_PRICE_ID_GROWTH: 'price_growth',
    STRIPE_PRICE_ID_PRO: 'price_pro',
  },
}))

import { POST } from '@/app/api/stripe/webhook/route'

const ME = 'user-1'
const interleaver = new Interleaver()
let fake: FakeStripe
let row: Row
let writes: number
let credits: number[]

function matches(where: string, params: readonly unknown[]): boolean {
  const equal = [...where.matchAll(/"users"\."(\w+)" = \$(\d+)/g)]
  const distinct = [...where.matchAll(/"users"\."(\w+)" is distinct from \$(\d+)/g)]
  const empty = [...where.matchAll(/"users"\."(\w+)" is null/g)]
  return (
    equal.every(([, column, n]) => row[column!] === params[Number(n) - 1]) &&
    empty.every(([, column]) => row[column!] === null) &&
    distinct.every(([, column, n]) => row[column!] !== params[Number(n) - 1])
  )
}

async function answer(sql: string, params: readonly unknown[]): Promise<unknown[][]> {
  await interleaver.step()
  const [head, where] = sql.split(' where ')
  if (sql.startsWith('insert into "token_ledger"')) {
    credits.push(params.find((param) => typeof param === 'number')!)
    return []
  }
  if (!matches(where!, params)) return []
  if (sql.startsWith('select')) {
    return [[...head!.split(' from ')[0]!.matchAll(/"(\w+)"/g)].map(([, column]) => row[column!])]
  }
  writes += 1
  for (const [, column, n] of head!.matchAll(/"(\w+)" = \$(\d+)/g)) {
    row[column!] = params[Number(n) - 1]
  }
  return []
}

function reset(plan: string | null = null, customer: string | null = null): void {
  fake = new FakeStripe()
  fake.before = () => interleaver.step()
  vi.spyOn(fake.client.webhooks, 'constructEvent').mockImplementation(
    (body) => JSON.parse(String(body)) as Stripe.Event,
  )
  holder.client = fake.client
  row = { id: ME, plan, stripe_customer_id: customer, token_reset_at: null }
  writes = 0
  credits = []
}

beforeEach(() => {
  vi.clearAllMocks()
  proxy.answer = answer
  reset()
})

/** An event as Stripe made it: its object is a copy from that moment. */
function event(type: string, object: object, id = 'evt_1'): string {
  return JSON.stringify({ id, type, data: { object } })
}
const updated = (sub: FakeSubscription): string => event('customer.subscription.updated', sub)
const deleted = (sub: FakeSubscription): string => event('customer.subscription.deleted', sub)

async function deliver(body: string): Promise<void> {
  const response = await POST(
    new NextRequest('http://localhost/api/stripe/webhook', {
      method: 'POST',
      body,
      headers: { 'stripe-signature': 'sig' },
    }),
  )
  expect(response.status).toBe(200)
}

function subscribed(plan: string | null, status = 'active', price = 'price_pro'): FakeSubscription {
  const customer = fake.addCustomer()
  row.plan = plan
  row.stripe_customer_id = customer
  return fake.addSubscription(customer, status, { items: itemsOn(price) })
}

function checkoutOf(sub: FakeSubscription, tier: string, over: object = {}): string {
  return event('checkout.session.completed', {
    client_reference_id: ME,
    customer: sub.customer,
    mode: 'subscription',
    payment_status: 'paid',
    subscription: sub.id,
    metadata: { tier },
    ...over,
  })
}

const lists = (): number => fake.calls.filter((call) => call.path === 'subscriptions').length

describe('a subscription event', () => {
  // What happens to that subscription is in webhook-gone.test.ts.
  it('for a customer of no account writes nothing, and reads no plan', async () => {
    const sub = fake.addSubscription(fake.addCustomer(), 'active', { metadata: { userId: ME } })
    await deliver(updated(sub))
    sub.status = 'canceled'
    await deliver(deleted(sub))
    expect(fake.calls).toEqual([])
    expect(writes).toBe(0)
  })

  it.each(['active', 'trialing'])('sets the plan of a subscription that is %s', async (status) => {
    await deliver(updated(subscribed(null, status, 'price_growth')))
    expect(row.plan).toBe('growth')
  })

  it('that changes nothing reads once and writes nothing', async () => {
    await deliver(updated(subscribed('pro')))
    expect(row.plan).toBe('pro')
    expect(writes).toBe(0)
    expect(lists()).toBe(1)
  })

  it('moves the plan when the person switches it in the billing portal', async () => {
    const sub = subscribed('starter', 'active', 'price_starter')
    sub.items = itemsOn('price_pro')
    await deliver(updated(sub))
    expect(row.plan).toBe('pro')
  })

  it('that is an old plan change arriving last keeps the plan of now', async () => {
    const sub = subscribed('starter', 'active', 'price_growth')
    const older = updated(sub)
    sub.items = itemsOn('price_pro')
    await deliver(updated(sub))
    await deliver(older)
    expect(row.plan).toBe('pro')
  })

  it('that says active but comes after the end leaves no plan', async () => {
    const sub = subscribed('pro')
    const late = updated(sub)
    sub.status = 'canceled'
    await deliver(deleted(sub))
    await deliver(late)
    expect(row.plan).toBeNull()
  })

  it('that says active and comes before the end is known clears the plan already', async () => {
    const sub = subscribed('pro')
    const late = updated(sub)
    sub.status = 'canceled'
    await deliver(late)
    expect(row.plan).toBeNull()
  })

  it('that says past_due but comes after the payment keeps the plan', async () => {
    const sub = subscribed('pro', 'past_due')
    const late = updated(sub)
    sub.status = 'active'
    await deliver(late)
    expect(row.plan).toBe('pro')
  })

  it.each(['canceled', 'past_due', 'paused'])('clears the plan when it is %s', async (status) => {
    await deliver(updated(subscribed('pro', status)))
    expect(row.plan).toBeNull()
  })

  it('that says past_due clears the plan when the subscription is unpaid by now', async () => {
    const sub = subscribed('pro', 'past_due')
    const late = updated(sub)
    sub.status = 'unpaid'
    await deliver(late)
    expect(row.plan).toBeNull()
  })

  it('that says active clears the plan when the subscription is past_due by now', async () => {
    const sub = subscribed('pro')
    const late = updated(sub)
    sub.status = 'past_due'
    await deliver(late)
    expect(row.plan).toBeNull()
  })

  // A checkout nobody finished says nothing about the plan.
  it.each(['incomplete', 'incomplete_expired', 'unpaid'])(
    'of a subscription that is %s leaves the plan alone',
    async (status) => {
      await deliver(updated(subscribed('pro', status)))
      expect(row.plan).toBe('pro')
      expect(writes).toBe(0)
    },
  )

  it('of an active subscription on an unknown price leaves the plan alone and warns', async () => {
    const sub = subscribed('pro', 'active', 'price_unknown')
    await deliver(updated(sub))
    expect(writes).toBe(0)
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      { event: 'stripe_subscription_unknown_price', subscriptionId: sub.id },
      expect.any(String),
    )
  })

  it.each(['active', 'canceled', 'past_due', 'paused'])(
    'that is %s leaves a comped plan alone',
    async (status) => {
      await deliver(updated(subscribed('comped', status)))
      expect(row.plan).toBe('comped')
      expect(writes).toBe(0)
    },
  )

  it('leaves a comped plan alone that was given while Stripe was read', async () => {
    const sub = subscribed('pro', 'canceled')
    fake.after = (call) => {
      if (call.path === 'subscriptions') row.plan = 'comped'
      fake.after = () => undefined
    }
    await deliver(deleted(sub))
    expect(row.plan).toBe('comped')
  })

  it('of a subscription with no items leaves the plan alone', async () => {
    const sub = subscribed('pro')
    sub.items = { data: [] }
    await deliver(updated(sub))
    expect(writes).toBe(0)
  })

  it('about an ended subscription keeps the plan of the newest live one', async () => {
    const ended = subscribed('pro')
    fake.addSubscription(ended.customer, 'active', { items: itemsOn('price_starter') })
    fake.addSubscription(ended.customer, 'trialing', { items: itemsOn('price_growth') })
    fake.addSubscription(ended.customer, 'active', { items: itemsOn('price_unknown') })
    ended.status = 'canceled'
    await deliver(deleted(ended))
    expect(row.plan).toBe('growth')
  })

  it('of a customer that is gone at Stripe clears the plan', async () => {
    const sub = subscribed('pro')
    fake.customers.get(sub.customer)!.deleted = true
    sub.status = 'canceled'
    await deliver(deleted(sub))
    expect(row.plan).toBeNull()
  })

  it('fails and writes nothing when Stripe does, so that Stripe sends it again', async () => {
    const sub = subscribed('pro', 'past_due')
    fake.before = () => {
      throw new FakeApiError(500, { type: 'api_error', message: 'Stripe is down' })
    }
    await expect(deliver(updated(sub))).rejects.toThrow('Stripe is down')
    expect(writes).toBe(0)
  })

  it('fails when the plan changes at every read, so that Stripe sends it again', async () => {
    const sub = subscribed(null)
    fake.after = () => {
      const [item] = sub.items.data
      sub.items = itemsOn(item!.price.id === 'price_pro' ? 'price_growth' : 'price_pro')
    }
    await expect(deliver(updated(sub))).rejects.toThrow('kept changing')
  })
})

describe('events at the same time as a change at Stripe', () => {
  /** Every order of handling `before` (made first) and of the change with its own event. */
  async function everyOrder(
    setUp: () => { before: string; change: () => string },
    check: () => void,
  ): Promise<number> {
    return interleaver.everyOrder(() => {
      reset()
      const { before, change } = setUp()
      return {
        actors: [
          () => deliver(before),
          async () => {
            await interleaver.step()
            await deliver(change())
          },
        ],
        check,
      }
    })
  }

  it('an update and the end of the subscription leave no plan in any order', async () => {
    const orders = await everyOrder(
      () => {
        const sub = subscribed('starter')
        return {
          before: updated(sub),
          change: () => {
            sub.status = 'canceled'
            return deleted(sub)
          },
        }
      },
      () => expect(row.plan).toBeNull(),
    )
    expect(orders).toBeGreaterThan(20)
  })

  it('past_due and the recovery leave the plan in any order', async () => {
    await everyOrder(
      () => {
        const sub = subscribed('pro', 'past_due')
        return {
          before: updated(sub),
          change: () => {
            sub.status = 'active'
            return updated(sub)
          },
        }
      },
      () => expect(row.plan).toBe('pro'),
    )
  })

  it('a checkout and the end of its subscription leave no plan in any order', async () => {
    const orders = await everyOrder(
      () => {
        const sub = fake.addSubscription(fake.addCustomer())
        return {
          before: checkoutOf(sub, 'pro'),
          change: () => {
            sub.status = 'canceled'
            return deleted(sub)
          },
        }
      },
      () => {
        expect(row.plan).toBeNull()
        expect(credits).toEqual([1500])
      },
    )
    expect(orders).toBeGreaterThan(20)
  })

  it('a checkout and a plan switch leave the new plan in any order', async () => {
    await everyOrder(
      () => {
        const sub = fake.addSubscription(fake.addCustomer(), 'active', {
          items: itemsOn('price_starter'),
        })
        return {
          before: checkoutOf(sub, 'starter'),
          change: () => {
            sub.items = itemsOn('price_growth')
            return updated(sub)
          },
        }
      },
      () => {
        expect(row.plan).toBe('growth')
        expect(credits).toEqual([200])
      },
    )
  })
})

describe('checkout.session.completed for a subscription', () => {
  it('works when the customer is on the row already', async () => {
    const sub = subscribed(null)
    await deliver(checkoutOf(sub, 'pro'))
    expect(row).toMatchObject({
      plan: 'pro',
      stripe_customer_id: sub.customer,
      token_reset_at: expect.any(String),
    })
    expect(credits).toEqual([1500])
    expect(lists()).toBe(0)
  })

  it('keeps the tier it bought when the price is unknown', async () => {
    const sub = fake.addSubscription(fake.addCustomer(), 'active', {
      items: itemsOn('price_unknown'),
    })
    await deliver(checkoutOf(sub, 'growth'))
    expect(row.plan).toBe('growth')
    expect(writes).toBe(1)
  })

  it('replaces a customer whose subscription is older', async () => {
    subscribed('starter', 'active', 'price_starter')
    const newer = fake.addSubscription(fake.addCustomer())
    await deliver(checkoutOf(newer, 'pro'))
    expect(row).toMatchObject({ plan: 'pro', stripe_customer_id: newer.customer })
  })

  // The end of the subscription came while no account had the customer yet, and
  // the read after the write failed: nothing else will clear the plan.
  it('sent again after its subscription ended leaves no plan', async () => {
    const sub = fake.addSubscription(fake.addCustomer())
    fake.before = () => {
      if (row.plan !== null) throw new FakeApiError(500, { type: 'api_error', message: 'down' })
    }
    await expect(deliver(checkoutOf(sub, 'pro'))).rejects.toThrow()
    expect(row.plan).toBe('pro')
    fake.before = () => undefined
    sub.status = 'canceled'
    await deliver(checkoutOf(sub, 'pro'))
    expect(row.plan).toBeNull()
  })

  it.each(['active', 'trialing'])(
    'credits but keeps the plan and customer of a newer %s subscription',
    async (status) => {
      const older = fake.addSubscription(fake.addCustomer())
      const newer = subscribed('growth', status, 'price_growth')
      await deliver(checkoutOf(older, 'pro'))
      expect(row).toMatchObject({ plan: 'growth', stripe_customer_id: newer.customer })
      expect(writes).toBe(0)
      expect(credits).toEqual([1500])
      expect(log.info).toHaveBeenCalledWith(
        { event: 'stripe_checkout_superseded', stripeEventId: 'evt_1' },
        expect.any(String),
      )
    },
  )

  it('replaces the customer of a newer subscription that is past_due', async () => {
    const older = fake.addSubscription(fake.addCustomer())
    subscribed(null, 'past_due', 'price_growth')
    await deliver(checkoutOf(older, 'pro'))
    expect(row).toMatchObject({ plan: 'pro', stripe_customer_id: older.customer })
  })

  it('fails and credits nothing when Stripe does, so that Stripe sends it again', async () => {
    const sub = fake.addSubscription(fake.addCustomer())
    let reads = 0
    fake.before = () => {
      reads += 1
      if (reads === 2) throw new FakeApiError(500, { type: 'api_error', message: 'Stripe is down' })
    }
    await expect(deliver(checkoutOf(sub, 'pro'))).rejects.toThrow('Stripe is down')
    expect(credits).toEqual([])
  })

  describe('that is not paid', () => {
    const UNPAID = { payment_status: 'unpaid' }

    it('sets no plan and no reset date, and links the customer', async () => {
      const sub = fake.addSubscription(fake.addCustomer())
      await deliver(checkoutOf(sub, 'pro', UNPAID))
      expect(row).toMatchObject({
        plan: null,
        token_reset_at: null,
        stripe_customer_id: sub.customer,
      })
      expect(credits).toEqual([])
    })

    it('leaves a customer that is linked already', async () => {
      const linked = subscribed('starter', 'canceled')
      const sub = fake.addSubscription(fake.addCustomer())
      await deliver(checkoutOf(sub, 'pro', UNPAID))
      expect(row).toMatchObject({ plan: 'starter', stripe_customer_id: linked.customer })
    })
  })
})
