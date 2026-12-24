// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type Stripe from 'stripe'
import type { StripePerson } from '@/server/stripe-account'
import { FakeApiError, FakeStripe, type StripeCall } from '../../tests/mocks/fake-stripe'
import { Interleaver } from '../../tests/mocks/interleave'

const holder = vi.hoisted(() => ({ client: undefined as unknown as Stripe }))
vi.mock('@/lib/stripe', () => ({
  get stripe() {
    return holder.client
  },
}))

const env = vi.hoisted(() => ({ NEXT_PUBLIC_APP_URL: 'https://app.example.com/' }))
vi.mock('@/env', () => ({ env }))

const mockReportError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/report-error', () => ({ reportError: mockReportError }))

// The one users row, with the store-if-unchanged rule of the real function
// (its SQL is covered by stripe-person.test.ts).
const row = vi.hoisted(() => ({ customer: null as string | null }))
vi.mock('@/server/stripe-person', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/stripe-person')>()),
  linkStripeCustomer: async (person: StripePerson, customerId: string) => {
    if (row.customer === person.stripeCustomerId) row.customer = customerId
    return row.customer
  },
}))
vi.mock('@/db', () => ({ db: {} }))

import { openSubscriptionCheckout, type CheckoutOutcome } from '@/server/subscription-checkout'

const ME = 'user-1'
const EMAIL = 'person@example.com'
const PARAMS = {
  success_url: 'https://app.example.com/tokens?success=1',
  line_items: [{ price: 'price_pro', quantity: 1 }],
  metadata: { tier: 'pro', credits: '1500' },
}

let fake: FakeStripe

function person(): StripePerson {
  return { id: ME, email: EMAIL, stripeCustomerId: row.customer }
}

function checkout(): Promise<CheckoutOutcome> {
  return openSubscriptionCheckout(person(), PARAMS)
}

function openIds(): string[] {
  return fake.sessions.filter((s) => s.status === 'open').map((s) => s.id)
}

function sent(method: string, path: RegExp): StripeCall[] {
  return fake.calls.filter((call) => call.method === method && path.test(call.path))
}

const isCreate = (call: StripeCall): boolean =>
  call.method === 'POST' && call.path === 'checkout/sessions'
const isExpire = (call: StripeCall): boolean => call.path.endsWith('/expire')
const isReRead = (call: StripeCall): boolean =>
  call.method === 'GET' && /^checkout\/sessions\/\w+$/.test(call.path)
const isSubscriptionList = (call: StripeCall): boolean => call.path === 'subscriptions'

const OUTAGE = new FakeApiError(500, { type: 'api_error', message: 'Stripe is down' })

function reset(): void {
  fake = new FakeStripe()
  holder.client = fake.client
  row.customer = null
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('a person with nothing at Stripe', () => {
  it('gets a checkout for a new customer that carries their id, stored on the row', async () => {
    const outcome = await checkout()
    const [session] = fake.sessions
    expect(outcome).toEqual({ status: 'open', url: session!.url })
    expect(row.customer).toBe(session!.customer)
    expect(fake.customers.get(row.customer!)).toMatchObject({
      email: EMAIL,
      metadata: { userId: ME },
    })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('sends the session with the person on it and on its subscription', async () => {
    await checkout()
    expect(sent('POST', /^checkout\/sessions$/)[0]!.params).toEqual({
      mode: 'subscription',
      client_reference_id: ME,
      customer: row.customer,
      success_url: PARAMS.success_url,
      'line_items[0][price]': 'price_pro',
      'line_items[0][quantity]': '1',
      'metadata[tier]': 'pro',
      'metadata[credits]': '1500',
      'subscription_data[metadata][userId]': ME,
      'subscription_data[metadata][site]': 'https://app.example.com',
    })
  })

  it('sells without the site marker when this deployment has no web address', async () => {
    env.NEXT_PUBLIC_APP_URL = ''
    try {
      expect(await checkout()).toMatchObject({ status: 'open' })
    } finally {
      env.NEXT_PUBLIC_APP_URL = 'https://app.example.com/'
    }
    const { params } = sent('POST', /^checkout\/sessions$/)[0]!
    expect(params).toMatchObject({ 'subscription_data[metadata][userId]': ME })
    expect(params).not.toHaveProperty(['subscription_data[metadata][site]'])
  })

  // Stripe answers a key it has seen with the first result again, a failure too,
  // for a day: a key that is the same at every try would keep them out that long.
  it('sends the customer with a new key at each try, so a failure is not answered again', async () => {
    fake.before = (call) => {
      if (call.path === 'customers') throw OUTAGE
    }
    expect(await checkout()).toEqual({ status: 'unavailable' })
    fake.before = () => undefined
    expect(await checkout()).toMatchObject({ status: 'open' })
    const keys = sent('POST', /^customers$/).map((call) => call.idempotencyKey)
    expect(keys).toHaveLength(2)
    expect(new Set(keys).size).toBe(2)
  })
})

describe('a person with a customer on the row', () => {
  it('reuses it', async () => {
    row.customer = fake.addCustomer(EMAIL)
    expect(await checkout()).toMatchObject({ status: 'open' })
    expect(fake.sessions[0]!.customer).toBe(row.customer)
    expect(sent('POST', /^customers$/)).toEqual([])
  })

  it('reuses it after an earlier subscription ended', async () => {
    row.customer = fake.addCustomer(EMAIL)
    fake.addSubscription(row.customer, 'canceled')
    expect(await checkout()).toMatchObject({ status: 'open' })
  })

  it('replaces one that no longer exists at Stripe', async () => {
    const gone = fake.addCustomer(EMAIL)
    fake.customers.get(gone)!.deleted = true
    row.customer = gone
    expect(await checkout()).toMatchObject({ status: 'open' })
    expect(row.customer).not.toBe(gone)
    expect(fake.sessions.map((s) => s.customer)).toEqual([row.customer])
  })

  it('replaces a second one that went away as well', async () => {
    for (let round = 0; round < 2; round += 1) {
      await checkout()
      fake.customers.get(row.customer!)!.deleted = true
    }
    expect(await checkout()).toMatchObject({ status: 'open' })
    expect(fake.customers.size).toBe(3)
  })

  it('keeps it when the refusal is about something else', async () => {
    row.customer = fake.addCustomer(EMAIL)
    fake.before = (call) => {
      if (isCreate(call)) {
        throw new FakeApiError(400, {
          type: 'invalid_request_error',
          code: 'resource_missing',
          param: 'line_items[0][price]',
          message: "No such price: 'price_pro'",
        })
      }
    }
    expect(await checkout()).toEqual({ status: 'unavailable' })
    expect(sent('POST', /^customers$/)).toEqual([])
  })
})

describe('a person with a subscription that can charge', () => {
  it.each(['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete'])(
    'gets no checkout while one is %s',
    async (status) => {
      row.customer = fake.addCustomer(EMAIL)
      fake.addSubscription(row.customer, status)
      expect(await checkout()).toEqual({ status: 'subscribed' })
      expect(fake.sessions).toEqual([])
    },
  )

  it('gets none either when an older customer of theirs has it', async () => {
    const older = fake.addSession({ client_reference_id: ME })
    fake.pay(older.id, EMAIL)
    row.customer = fake.addCustomer(EMAIL)
    expect(await checkout()).toEqual({ status: 'subscribed' })
    expect(sent('POST', /./)).toEqual([])
  })
})

describe('other open checkouts', () => {
  it("expires this person's subscription checkouts and leaves the rest open", async () => {
    const mine = fake.addSession({ client_reference_id: ME })
    const pack = fake.addSession({ client_reference_id: ME, mode: 'payment' })
    const theirs = fake.addSession({ client_reference_id: 'user-2' })
    expect(await checkout()).toMatchObject({ status: 'open' })
    expect(mine.status).toBe('expired')
    expect(openIds()).toEqual([pack.id, theirs.id, fake.sessions.at(-1)!.id])
  })

  it('goes on when an expire is refused because the session has expired already', async () => {
    const other = fake.addSession({ client_reference_id: ME })
    fake.before = (call) => {
      if (isExpire(call)) other.status = 'expired'
    }
    expect(await checkout()).toMatchObject({ status: 'open' })
  })

  // Its customer is its own, and its email is not the row's, so only the
  // session itself leads to the subscription.
  it('counts the subscription of a session that completed as it was being expired', async () => {
    const other = fake.addSession({ client_reference_id: ME })
    fake.before = (call) => {
      if (isExpire(call)) fake.pay(other.id, 'someone@example.com')
    }
    expect(await checkout()).toEqual({ status: 'subscribed' })
    expect(openIds()).toEqual([])
  })

  it.each([
    ['the expire fails and the session is still open', isExpire],
    [
      'the expire fails and so does reading the session',
      (c: StripeCall) => isExpire(c) || isReRead(c),
    ],
  ])('hands out nothing when %s', async (_label, fails) => {
    const other = fake.addSession({ client_reference_id: ME })
    fake.before = (call) => {
      if (fails(call) && call.path.includes(`${other.id}`)) throw OUTAGE
    }
    expect(await checkout()).toEqual({ status: 'unavailable' })
    expect(openIds()).toEqual([other.id])
    expect(mockReportError).toHaveBeenCalledTimes(1)
  })
})

describe('Stripe failing on the way', () => {
  // Every request of a checkout that has one other session to expire, in turn.
  it('hands out no address and leaves no new session open, whichever request fails', async () => {
    fake.addSession({ client_reference_id: ME })
    await checkout()
    const total = fake.calls.length
    expect(total).toBe(8)
    for (let failing = 1; failing <= total; failing += 1) {
      reset()
      const other = fake.addSession({ client_reference_id: ME })
      fake.before = () => {
        if (fake.calls.length === failing) throw OUTAGE
      }
      expect(await checkout()).toEqual({ status: 'unavailable' })
      expect(openIds().filter((id) => id !== other.id)).toEqual([])
    }
  })

  it('still answers when the new session cannot be expired', async () => {
    row.customer = fake.addCustomer(EMAIL)
    fake.before = (call) => {
      if (isReRead(call) || isExpire(call)) throw OUTAGE
    }
    expect(await checkout()).toEqual({ status: 'unavailable' })
    expect(mockReportError).toHaveBeenCalledTimes(2)
  })

  it('a session whose answer was lost is expired by the next checkout', async () => {
    fake.after = (call) => {
      if (isCreate(call)) throw new TypeError('connection reset')
    }
    expect(await checkout()).toEqual({ status: 'unavailable' })
    fake.after = () => undefined
    expect(await checkout()).toMatchObject({ status: 'open' })
    expect(openIds()).toEqual([fake.sessions.at(-1)!.id])
  })
})

describe('two checkouts at once', () => {
  const turns = new Interleaver()

  // Each request to Stripe is a step, but for the subscription list: it follows
  // the list of completed sessions, and the two are one look.
  function eachRequestIsAStep(): void {
    fake.before = (call) => (isSubscriptionList(call) ? undefined : turns.step())
  }

  // The same with the first look out of the way: nothing is there to be found.
  function eachRequestAfterTheFirstLookIsAStep(): void {
    fake.before = (call) => {
      if (isSubscriptionList(call)) return undefined
      const first = call.params.status === 'complete' && !fake.calls.some(isCreate)
      return first ? undefined : turns.step()
    }
  }

  /** Every address handed out, and whether its page still takes a payment. */
  function live(outcomes: readonly CheckoutOutcome[]): string[] {
    return outcomes.flatMap((outcome) => {
      if (outcome.status !== 'open') return []
      return fake.sessions
        .filter((s) => s.url === outcome.url && s.status === 'open')
        .map((s) => s.id)
    })
  }

  function subscriptionsThatCharge(): number {
    return fake.subscriptions.filter((s) => s.status === 'active').length
  }

  it.each([
    ['with a customer on the row', true],
    ['with no customer yet', false],
  ])(
    '%s, at most one address stays payable in any order',
    async (_label, linked) => {
      const endings = new Set<string>()
      const orders = await turns.everyOrder(() => {
        reset()
        if (linked) row.customer = fake.addCustomer(EMAIL)
        eachRequestAfterTheFirstLookIsAStep()
        const outcomes: CheckoutOutcome[] = []
        const request = async (): Promise<void> => {
          outcomes.push(await checkout())
        }
        return {
          actors: [request, request],
          check: async () => {
            const payable = live(outcomes)
            expect(payable.length).toBeLessThanOrEqual(1)
            expect(openIds()).toEqual(payable)
            // Each may have made a customer; both use the one on the row.
            expect(new Set(fake.sessions.map((s) => s.customer))).toEqual(new Set([row.customer]))
            endings.add(
              outcomes
                .map((o) => o.status)
                .sort()
                .join('+') + `:${payable.length}`,
            )
            if (payable.length > 0) return
            // Each request expired the other's page: one more try gives one that works.
            fake.before = () => undefined
            const again = await checkout()
            expect(again.status).toBe('open')
            expect(live([again])).toHaveLength(1)
            expect(openIds()).toEqual(live([again]))
          },
        }
      })
      expect(orders).toBeGreaterThan(100)
      // `open+unavailable:0`: the page of the first is expired by the second, whose
      // own was expired by the first. Trying again works from there.
      expect([...endings].sort()).toEqual([
        'open+open:1',
        'open+unavailable:0',
        'open+unavailable:1',
        'unavailable+unavailable:0',
      ])
    },
    60_000,
  )

  it('a person who pays the moment an address arrives ends with one subscription', async () => {
    const endings = new Set<string>()
    await turns.everyOrder(() => {
      reset()
      row.customer = fake.addCustomer(EMAIL)
      eachRequestIsAStep()
      const outcomes: CheckoutOutcome[] = []
      const request = async (): Promise<void> => {
        const outcome = await checkout()
        outcomes.push(outcome)
        for (const id of live([outcome])) fake.pay(id, EMAIL)
      }
      return {
        actors: [request, request],
        check: () => {
          expect(live(outcomes)).toEqual([])
          expect(subscriptionsThatCharge()).toBeLessThanOrEqual(1)
          endings.add(
            outcomes
              .map((o) => o.status)
              .sort()
              .join('+') + `:${subscriptionsThatCharge()}`,
          )
        },
      }
    })
    expect([...endings].sort()).toEqual([
      'open+subscribed:1',
      'open+unavailable:1',
      'unavailable+unavailable:0',
    ])
  }, 60_000)

  // A page that was open before, with a customer and an email of its own, paid
  // at any moment of a new request; then the new address is paid as well.
  it('an older page paid at any moment leaves one subscription', async () => {
    const endings = new Set<string>()
    await turns.everyOrder(() => {
      reset()
      row.customer = fake.addCustomer(EMAIL)
      const older = fake.addSession({ client_reference_id: ME })
      eachRequestIsAStep()
      let outcome!: CheckoutOutcome
      return {
        actors: [
          async () => {
            outcome = await checkout()
          },
          async () => {
            await turns.step()
            fake.pay(older.id, EMAIL)
          },
        ],
        check: () => {
          for (const id of live([outcome])) fake.pay(id, EMAIL)
          expect(subscriptionsThatCharge()).toBe(1)
          expect(openIds()).toEqual([])
          endings.add(outcome.status)
        },
      }
    })
    expect([...endings].sort()).toEqual(['open', 'subscribed'])
  })

  it('says so when the other request took over and its page was paid already', async () => {
    row.customer = fake.addCustomer(EMAIL)
    let interrupted = false
    fake.before = async (call) => {
      // The other request comes and goes, and is paid, before the last read.
      if (!isReRead(call) || interrupted) return
      interrupted = true
      const other = await checkout()
      fake.pay(live([other])[0]!, EMAIL)
    }
    expect(await checkout()).toEqual({ status: 'subscribed' })
    expect(subscriptionsThatCharge()).toBe(1)
    expect(openIds()).toEqual([])
  })
})
