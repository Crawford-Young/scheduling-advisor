// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type Stripe from 'stripe'
import { FakeApiError, FakeStripe } from '../../tests/mocks/fake-stripe'

const holder = vi.hoisted(() => ({ client: undefined as unknown as Stripe }))
vi.mock('@/lib/stripe', () => ({
  get stripe() {
    return holder.client
  },
}))

import {
  chargeableSubscriptions,
  closeCheckoutSession,
  endSubscription,
  hasEnded,
  isMissingAtStripe,
  openCheckoutSessions,
  stripeCustomerIds,
  type StripePerson,
} from '@/server/stripe-account'

const EMAIL = 'person@example.com'
const OTHER_ID = 'user-2'

let fake: FakeStripe

function person(stripeCustomerId: string | null = null): StripePerson {
  return { id: 'user-1', email: EMAIL, stripeCustomerId }
}

function ids(rows: readonly { readonly id: string }[]): string[] {
  return rows.map((row) => row.id)
}

/** Answers the nth and later calls to `path` with a server error. */
function failFrom(path: string, nth: number): void {
  let seen = 0
  fake.before = (call) => {
    if (call.path === path) seen += 1
    if (seen >= nth) throw new FakeApiError(500, { type: 'api_error', message: 'try later' })
  }
}

beforeEach(() => {
  fake = new FakeStripe()
  holder.client = fake.client
})

describe('openCheckoutSessions', () => {
  it("answers only this person's open sessions, from every page", async () => {
    fake.pageSize = 2
    const mine = [
      fake.addSession({ client_reference_id: 'user-1' }),
      fake.addSession({ client_reference_id: 'user-1', mode: 'payment' }),
    ]
    fake.addSession({ client_reference_id: OTHER_ID, customer_details: { email: EMAIL } })
    fake.addSession({ client_reference_id: null })
    fake.addSession({ client_reference_id: 'user-1', status: 'complete' })
    fake.addSession({ client_reference_id: 'user-1', status: 'expired' })
    mine.push(fake.addSession({ client_reference_id: 'user-1' }))

    const found = await openCheckoutSessions(person())

    expect(ids(found).sort()).toEqual(ids(mine).sort())
    expect(fake.calls.map((call) => call.params.status)).toEqual(['open', 'open', 'open'])
  })

  it('fails when a later page fails, never answering the part it has', async () => {
    fake.pageSize = 1
    fake.addSession({ client_reference_id: 'user-1' })
    fake.addSession({ client_reference_id: 'user-1' })
    failFrom('checkout/sessions', 2)
    await expect(openCheckoutSessions(person())).rejects.toThrow('try later')
  })
})

describe('stripeCustomerIds', () => {
  it('is empty for a person with no customer and no checkout', async () => {
    expect(await stripeCustomerIds(person())).toEqual([])
  })

  it("joins the row's customer and those of the person's completed sessions, once each", async () => {
    fake.pageSize = 2
    const complete = { status: 'complete' as const, customer_details: { email: EMAIL } }
    const mine = { ...complete, client_reference_id: 'user-1' }
    fake.addSession({ ...mine, customer: 'cus_row' })
    fake.addSession({ ...mine, customer: 'cus_old' })
    fake.addSession({ ...mine, customer: 'cus_old' })
    // A one-off payment by a guest has no customer.
    fake.addSession({ ...mine, mode: 'payment', customer: null })
    // The email alone never decides.
    fake.addSession({ ...complete, client_reference_id: OTHER_ID, customer: 'cus_other' })
    fake.addSession({ ...complete, client_reference_id: null, customer: 'cus_nobody' })
    // Not completed: nothing was bought there.
    fake.addSession({ ...mine, status: 'expired', customer: 'cus_expired' })

    expect(await stripeCustomerIds(person('cus_row'))).toEqual(['cus_row', 'cus_old'])
    expect(fake.calls[0]?.params).toMatchObject({
      status: 'complete',
      'customer_details[email]': EMAIL,
    })
  })

  it('reads the id of an expanded customer', async () => {
    fake.addSession({
      status: 'complete',
      client_reference_id: 'user-1',
      customer_details: { email: EMAIL },
      customer: { id: 'cus_expanded', object: 'customer' } as unknown as string,
    })
    expect(await stripeCustomerIds(person())).toEqual(['cus_expanded'])
  })

  it('fails when Stripe fails, even with a customer on the row', async () => {
    failFrom('checkout/sessions', 1)
    await expect(stripeCustomerIds(person('cus_row'))).rejects.toThrow('try later')
  })
})

describe('chargeableSubscriptions', () => {
  it('answers every subscription but the ended ones, from every customer and page', async () => {
    fake.pageSize = 2
    const [a, b] = [fake.addCustomer(), fake.addCustomer()]
    const live = ['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete', 'new_status']
    const expected = live.map((status) => fake.addSubscription(a, status).id)
    fake.addSubscription(a, 'canceled')
    fake.addSubscription(b, 'incomplete_expired')
    expected.push(fake.addSubscription(b).id)
    fake.addSubscription(fake.addCustomer())

    const found = await chargeableSubscriptions([a, b, a])

    expect(ids(found).sort()).toEqual(expected.sort())
    expect(new Set(fake.calls.map((call) => call.params.status))).toEqual(new Set(['all']))
  })

  it('asks nothing for no customers', async () => {
    expect(await chargeableSubscriptions([])).toEqual([])
    expect(fake.calls).toEqual([])
  })

  it('finds nothing on a customer Stripe answers as gone, and still reads the others', async () => {
    const gone = fake.addCustomer()
    fake.customers.get(gone)!.deleted = true
    const kept = fake.addSubscription(fake.addCustomer())
    expect(ids(await chargeableSubscriptions(['cus_never', gone, kept.customer]))).toEqual([
      kept.id,
    ])
  })

  it('fails when a later page or customer fails', async () => {
    fake.pageSize = 1
    const customer = fake.addCustomer()
    fake.addSubscription(customer)
    fake.addSubscription(customer)
    failFrom('subscriptions', 2)
    await expect(chargeableSubscriptions([customer])).rejects.toThrow('try later')
  })

  const missing = { type: 'invalid_request_error', code: 'resource_missing' }
  it.each<[string, number, ConstructorParameters<typeof FakeApiError>[1]]>([
    ['another missing thing', 400, { ...missing, param: 'starting_after', message: 'No such x' }],
    ['a missing thing with no param', 400, { ...missing, message: 'No such x' }],
    [
      'another refusal of the customer',
      400,
      { type: 'invalid_request_error', param: 'customer', message: 'Invalid customer' },
    ],
    ['a wrong key', 401, { type: 'invalid_request_error', message: 'Invalid API Key' }],
    ['a rate limit', 429, { type: 'rate_limit_error', message: 'Too many requests' }],
    [
      'a live customer asked for with a test key',
      400,
      {
        ...missing,
        param: 'customer',
        message:
          "No such customer: 'cus_1'; a similar object exists in live mode, but a test mode key was used to make this request.",
      },
    ],
  ])('fails on %s instead of finding nothing', async (_label, status, body) => {
    fake.before = () => {
      throw new FakeApiError(status, body)
    }
    await expect(chargeableSubscriptions(['cus_1'])).rejects.toThrow(body.message)
  })

  it('fails on a lost connection', async () => {
    fake.before = () => {
      throw new TypeError('socket closed')
    }
    await expect(chargeableSubscriptions(['cus_1'])).rejects.toThrow()
  })
})

describe('isMissingAtStripe', () => {
  it.each([
    ['nothing', undefined],
    ['a string', 'resource_missing'],
    ['a plain error with the code', Object.assign(new Error('x'), { code: 'resource_missing' })],
  ])('is false for %s', (_label, error) => {
    expect(isMissingAtStripe(error)).toBe(false)
  })

  it('is true for a customer Stripe has never had', async () => {
    const error: unknown = await fake.client.customers
      .retrieve('cus_never')
      .catch((e: unknown) => e)
    expect(isMissingAtStripe(error)).toBe(true)
  })
})

describe('closeCheckoutSession', () => {
  /** Runs `change` as the expire arrives, so that Stripe refuses it. */
  function justBeforeExpire(change: () => void): void {
    fake.before = (call) => {
      if (call.path.endsWith('/expire')) change()
    }
  }

  it('expires an open page, which then has no customer to look at', async () => {
    const session = fake.addSession()
    expect(await closeCheckoutSession(session.id)).toBeNull()
    expect(session.status).toBe('expired')
  })

  it('takes a page that expired by itself as closed', async () => {
    const session = fake.addSession()
    justBeforeExpire(() => (session.status = 'expired'))
    expect(await closeCheckoutSession(session.id)).toBeNull()
  })

  it('answers the customer of a page that was paid first', async () => {
    const session = fake.addSession()
    justBeforeExpire(() => fake.pay(session.id))
    expect(await closeCheckoutSession(session.id)).toBe(session.customer)
    expect(session.customer).toMatch(/^cus_/)
  })

  it('needs no customer from a paid page of a one-off purchase', async () => {
    const session = fake.addSession({ mode: 'payment' })
    justBeforeExpire(() => fake.pay(session.id))
    expect(await closeCheckoutSession(session.id)).toBeNull()
  })

  it.each([
    ['is still open', { status: 'open' as const }],
    ['was paid for a subscription and names no customer', { status: 'complete' as const }],
  ])('fails when the expire does and the page %s', async (_label, over) => {
    const session = fake.addSession(over)
    justBeforeExpire(() => {
      throw new FakeApiError(500, { type: 'api_error', message: 'try later' })
    })
    await expect(closeCheckoutSession(session.id)).rejects.toThrow('try later')
  })
})

describe('endSubscription', () => {
  const refused = new FakeApiError(500, { type: 'api_error', message: 'try later' })

  it('cancels it at once', async () => {
    const subscription = fake.addSubscription(fake.addCustomer())
    expect(await endSubscription(subscription.id)).toBeNull()
    expect(subscription.status).toBe('canceled')
  })

  it.each(['canceled', 'incomplete_expired'])('takes one that is %s as ended', async (status) => {
    const { id } = fake.addSubscription(fake.addCustomer(), status)
    fake.before = (call) => {
      if (call.method === 'DELETE') throw refused
    }
    expect(await endSubscription(id)).toBeNull()
  })

  it('takes one that Stripe does not have as ended, without another read', async () => {
    expect(await endSubscription('sub_never')).toBeNull()
    expect(fake.calls).toHaveLength(1)
  })

  it('answers the error when Stripe refused and it goes on', async () => {
    const { id } = fake.addSubscription(fake.addCustomer(), 'past_due')
    fake.before = (call) => {
      if (call.method === 'DELETE') throw refused
    }
    expect(await endSubscription(id)).toMatchObject({ message: 'try later' })
  })

  it('throws when it cannot tell whether it ended', async () => {
    const { id } = fake.addSubscription(fake.addCustomer())
    fake.before = () => {
      throw refused
    }
    await expect(endSubscription(id)).rejects.toThrow('try later')
  })
})

describe('hasEnded', () => {
  it.each([
    ['canceled', true],
    ['incomplete_expired', true],
    ['active', false],
    ['past_due', false],
    ['new_status', false],
  ])('a subscription that is %s: %s', (status, ended) => {
    expect(hasEnded({ status } as Stripe.Subscription)).toBe(ended)
  })
})
