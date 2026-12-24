// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type Stripe from 'stripe'
import { FakeApiError, FakeStripe, type StripeCall } from '../../../tests/mocks/fake-stripe'

const holder = vi.hoisted(() => ({ client: undefined as unknown as Stripe }))
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock('@/lib/stripe', () => ({
  get stripe() {
    return holder.client
  },
}))
vi.mock('@/lib/logger', () => ({ logger: { warn } }))

import { BILLING_TIMEOUT_MS, endBilling } from '@/server/account-delete/billing'
import type { StripePerson } from '@/server/stripe-account'

const EMAIL = 'person@example.com'
const SERVER_ERROR = new FakeApiError(500, { type: 'api_error', message: `try later ${EMAIL}` })

let fake: FakeStripe

function person(stripeCustomerId: string | null = null): StripePerson {
  return { id: 'user-1', email: EMAIL, stripeCustomerId }
}

function statuses(): string[] {
  return fake.subscriptions.map((s) => s.status)
}

function writes(): string[] {
  return fake.calls.filter((c) => c.method !== 'GET').map((c) => `${c.method} ${c.path}`)
}

function isCancel(call: StripeCall): boolean {
  return call.method === 'DELETE'
}

function isExpire(call: StripeCall): boolean {
  return call.path.endsWith('/expire')
}

beforeEach(() => {
  fake = new FakeStripe()
  holder.client = fake.client
  warn.mockReset()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('endBilling with nothing to charge', () => {
  it('looks for open sessions even without a customer, and writes nothing', async () => {
    expect(await endBilling(person())).toEqual({ ok: true, ended: false })
    expect(fake.calls[0]).toMatchObject({ path: 'checkout/sessions', params: { status: 'open' } })
    expect(writes()).toEqual([])
    expect(warn).not.toHaveBeenCalled()
  })

  it('leaves ended subscriptions and other people alone', async () => {
    const mine = fake.addCustomer(EMAIL)
    fake.addSubscription(mine, 'canceled')
    fake.addSubscription(mine, 'incomplete_expired')
    fake.addSubscription(fake.addCustomer(EMAIL))
    fake.addSession({ client_reference_id: 'user-2' })
    expect(await endBilling(person(mine))).toEqual({ ok: true, ended: false })
    expect(writes()).toEqual([])
  })

  it('takes a customer that Stripe no longer has as nothing left', async () => {
    expect(await endBilling(person('cus_gone'))).toEqual({ ok: true, ended: false })
  })
})

describe('endBilling with subscriptions', () => {
  it.each(['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete'])(
    'ends one that is %s, at once',
    async (status) => {
      const customer = fake.addCustomer(EMAIL)
      const { id } = fake.addSubscription(customer, status, { cancel_at_period_end: true })
      expect(await endBilling(person(customer))).toEqual({ ok: true, ended: true })
      expect(statuses()).toEqual(['canceled'])
      expect(writes()).toEqual([`DELETE subscriptions/${id}`])
    },
  )

  it('ends every one, over every customer the person paid as', async () => {
    const known = fake.addCustomer(EMAIL)
    fake.addSubscription(known)
    fake.addSubscription(known, 'past_due')
    fake.pay(fake.addSession({ client_reference_id: 'user-1' }).id, EMAIL)
    expect(await endBilling(person(known))).toEqual({ ok: true, ended: true })
    expect(statuses()).toEqual(['canceled', 'canceled', 'canceled'])
  })

  it('takes one that ended between the list and the cancel as done', async () => {
    const customer = fake.addCustomer(EMAIL)
    const subscription = fake.addSubscription(customer)
    fake.before = (call) => {
      if (isCancel(call)) subscription.status = 'canceled'
    }
    expect(await endBilling(person(customer))).toEqual({ ok: true, ended: true })
  })

  it('takes a cancel whose answer was lost as done once Stripe says it ended', async () => {
    const customer = fake.addCustomer(EMAIL)
    fake.addSubscription(customer)
    fake.after = (call) => {
      if (isCancel(call)) throw new Error('socket hang up')
    }
    expect(await endBilling(person(customer))).toEqual({ ok: true, ended: true })
  })
})

describe('endBilling with open checkout pages', () => {
  it('closes them before it looks at subscriptions', async () => {
    const customer = fake.addCustomer(EMAIL)
    fake.addSubscription(customer)
    const sessions = [
      fake.addSession({ client_reference_id: 'user-1' }),
      fake.addSession({ client_reference_id: 'user-1', mode: 'payment' }),
    ]
    expect(await endBilling(person(customer))).toEqual({ ok: true, ended: true })
    expect(sessions.map((s) => s.status)).toEqual(['expired', 'expired'])
    const paths = fake.calls.map((c) => c.path)
    expect(paths.findLastIndex((p) => p.endsWith('/expire'))).toBeLessThan(
      paths.indexOf('subscriptions'),
    )
  })

  it('ends the subscription of a page that was paid before it could be closed', async () => {
    const session = fake.addSession({ client_reference_id: 'user-1' })
    fake.before = (call) => {
      // Paid under another address, so only the session itself names the customer.
      if (isExpire(call)) fake.pay(session.id, 'other@example.com')
    }
    expect(await endBilling(person())).toEqual({ ok: true, ended: true })
    expect(statuses()).toEqual(['canceled'])
  })

  it('needs no customer from a paid page that made none', async () => {
    const session = fake.addSession({ client_reference_id: 'user-1', mode: 'payment' })
    fake.before = (call) => {
      if (isExpire(call)) fake.pay(session.id)
    }
    expect(await endBilling(person())).toEqual({ ok: true, ended: false })
  })

  it('goes on when a page expired by itself', async () => {
    const session = fake.addSession({ client_reference_id: 'user-1' })
    fake.before = (call) => {
      if (isExpire(call)) session.status = 'expired'
    }
    expect(await endBilling(person())).toEqual({ ok: true, ended: false })
  })

  it('stops when a page stays open, before any subscription is touched', async () => {
    const customer = fake.addCustomer(EMAIL)
    fake.addSubscription(customer)
    fake.addSession({ client_reference_id: 'user-1' })
    fake.before = (call) => {
      if (isExpire(call)) throw SERVER_ERROR
    }
    expect(await endBilling(person(customer))).toEqual({ ok: false, ended: 'none' })
    expect(statuses()).toEqual(['active'])
  })

  it('looks again for a page opened meanwhile, and gives up when they keep coming', async () => {
    const customer = fake.addCustomer(EMAIL)
    fake.addSubscription(customer)
    let late = 1
    fake.after = (call) => {
      if (call.path === 'subscriptions' && late-- > 0) {
        fake.addSession({ client_reference_id: 'user-1' })
      }
    }
    expect(await endBilling(person(customer))).toEqual({ ok: true, ended: true })
    expect(fake.sessions.map((s) => s.status)).toEqual(['expired'])

    late = Infinity
    fake.addSession({ client_reference_id: 'user-1' })
    expect(await endBilling(person(customer))).toEqual({ ok: false, ended: 'none' })
  })
})

describe('endBilling when Stripe fails', () => {
  it.each(['checkout/sessions', 'subscriptions'])(
    'ends nothing when %s cannot be read',
    async (path) => {
      const customer = fake.addCustomer(EMAIL)
      fake.addSubscription(customer)
      fake.before = (call) => {
        if (call.path === path) throw SERVER_ERROR
      }
      expect(await endBilling(person(customer))).toEqual({ ok: false, ended: 'none' })
      expect(writes()).toEqual([])
    },
  )

  it('says none ended when the only cancel was refused', async () => {
    const customer = fake.addCustomer(EMAIL)
    fake.addSubscription(customer)
    fake.before = (call) => {
      if (isCancel(call)) throw SERVER_ERROR
    }
    expect(await endBilling(person(customer))).toEqual({ ok: false, ended: 'none' })
  })

  it('says some ended when a later cancel was refused', async () => {
    const customer = fake.addCustomer(EMAIL)
    fake.addSubscription(customer)
    fake.addSubscription(customer)
    let cancels = 0
    fake.before = (call) => {
      if (isCancel(call) && ++cancels === 2) throw SERVER_ERROR
    }
    expect(await endBilling(person(customer))).toEqual({ ok: false, ended: 'some' })
    expect(statuses().toSorted()).toEqual(['active', 'canceled'])
  })

  it('is unsure when a cancel failed and the subscription cannot be read back', async () => {
    const customer = fake.addCustomer(EMAIL)
    const { id } = fake.addSubscription(customer)
    fake.before = (call) => {
      if (call.path === `subscriptions/${id}`) throw new Error('socket hang up')
    }
    expect(await endBilling(person(customer))).toEqual({ ok: false, ended: 'unsure' })
  })

  it('logs ids and error names only', async () => {
    const customer = fake.addCustomer(EMAIL)
    fake.addSubscription(customer)
    fake.before = (call) => {
      if (isCancel(call)) throw SERVER_ERROR
    }
    await endBilling(person(customer))
    expect(warn).toHaveBeenCalledWith(
      {
        event: 'account_billing_not_ended',
        userId: 'user-1',
        ended: 'none',
        errorName: expect.any(String),
      },
      expect.any(String),
    )
    expect(JSON.stringify(warn.mock.calls)).not.toContain(EMAIL)
  })
})

describe('endBilling when Stripe hangs', () => {
  async function giveUp(customer: string): Promise<unknown> {
    vi.useFakeTimers()
    const result = endBilling(person(customer))
    await vi.advanceTimersByTimeAsync(BILLING_TIMEOUT_MS)
    return result
  }

  it('gives up on a read, and sends no write once it is answered', async () => {
    const customer = fake.addCustomer(EMAIL)
    fake.addSubscription(customer)
    const { promise, resolve } = Promise.withResolvers<void>()
    fake.before = (call) => (call.path === 'subscriptions' ? promise : undefined)
    expect(await giveUp(customer)).toEqual({ ok: false, ended: 'none' })
    resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(writes()).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('closes no page either once it has given up', async () => {
    const customer = fake.addCustomer(EMAIL)
    fake.addSession({ client_reference_id: 'user-1' })
    const { promise, resolve } = Promise.withResolvers<void>()
    fake.before = () => promise
    expect(await giveUp(customer)).toEqual({ ok: false, ended: 'none' })
    resolve()
    await vi.advanceTimersByTimeAsync(0)
    expect(writes()).toEqual([])
  })

  it('is unsure when a cancel was under way', async () => {
    const customer = fake.addCustomer(EMAIL)
    fake.addSubscription(customer)
    fake.before = (call) => (isCancel(call) ? new Promise<void>(() => undefined) : undefined)
    expect(await giveUp(customer)).toEqual({ ok: false, ended: 'unsure' })
  })
})
