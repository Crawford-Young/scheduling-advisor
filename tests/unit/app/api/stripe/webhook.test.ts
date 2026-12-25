// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { NextRequest } from 'next/server'

const mockWhereUpdate = vi.hoisted(() => vi.fn().mockResolvedValue([]))
const mockSetUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhereUpdate }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockSetUpdate }))

const mockWhereSelect = vi.hoisted(() =>
  vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([]) }),
)
const mockFromSelect = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhereSelect }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFromSelect }))

// A stand-in for the credit write (src/server/stripe-credit.ts, held on Postgres
// by tests/integration/stripe-credit.pg.test.ts): one row per event type and object.
interface LedgerRow {
  readonly id: string
  readonly userId: string
  readonly type: string
  readonly amount: number
}
const ledger = vi.hoisted(() => [] as LedgerRow[])
const mockInsert = vi.hoisted(() => vi.fn())
const mockValuesInsert = vi.hoisted(() => vi.fn())
vi.mock('@/server/stripe-credit', async () => {
  const { stripeObjectLedgerId } = await import('@/lib/stripe-ledger-id')
  return {
    creditTokens: async (
      event: { type: string; data: { object: { id: string } } },
      userId: string,
      amount: number,
      type: string,
    ) => {
      const row = {
        id: stripeObjectLedgerId(event.type, event.data.object.id),
        userId,
        type,
        amount,
      }
      mockInsert()
      mockValuesInsert(row)
      if (!ledger.some(({ id }) => id === row.id)) ledger.push(row)
    },
  }
})

const mockConstructEvent = vi.hoisted(() => vi.fn())
const mockRetrieveSubscription = vi.hoisted(() =>
  vi.fn().mockResolvedValue({
    status: 'active',
    items: { data: [{ current_period_end: 1800000000 }] },
  }),
)
// What Stripe lists for the customer of a subscription event.
const listed = vi.hoisted(() => [] as Record<string, unknown>[])

vi.mock('@/db', () => ({
  db: { update: mockUpdate, select: mockSelect },
}))

vi.mock('@/db/schema', () => ({
  users: { stripeCustomerId: 'users.stripe_customer_id' },
}))

// Spied so a test can see the "no customer linked yet" guard on a link write.
const mockIsNull = vi.hoisted(() => vi.fn())
vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>()
  mockIsNull.mockImplementation(actual.isNull)
  return { ...actual, isNull: mockIsNull }
})

vi.mock('@/lib/stripe', () => ({
  stripe: {
    checkout: { sessions: { list: async () => ({ data: [] }) } },
    webhooks: { constructEvent: mockConstructEvent },
    subscriptions: {
      retrieve: mockRetrieveSubscription,
      list: async function* () {
        yield* listed
      },
    },
  },
}))

// The person of a checkout has an account; webhook-gone.test.ts is about one who has none.
vi.mock('@/server/stripe-person', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/stripe-person')>()),
  loadStripePerson: async (id: string) => ({
    id,
    email: 'person@example.com',
    stripeCustomerId: null,
  }),
}))

const mockLoggerWarn = vi.hoisted(() => vi.fn())
const mockLoggerInfo = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', () => ({ logger: { warn: mockLoggerWarn, info: mockLoggerInfo } }))

vi.mock('@/env', () => ({
  env: {
    STRIPE_WEBHOOK_SECRET: 'whsec_test',
    STRIPE_PRICE_ID_STARTER: 'price_starter',
    STRIPE_PRICE_ID_GROWTH: 'price_growth',
    STRIPE_PRICE_ID_PRO: 'price_pro',
  },
}))

import { POST } from '@/app/api/stripe/webhook/route'
import { stripeObjectLedgerId } from '@/lib/stripe-ledger-id'

/** The id of the session or invoice in the test event `eventId`. */
const objectId = (eventId: string): string => eventId.replace('evt_', 'obj_')
const checkoutCredit = (eventId: string): string =>
  stripeObjectLedgerId('checkout.session.completed', objectId(eventId))
const renewalCredit = (eventId: string): string =>
  stripeObjectLedgerId('invoice.paid', objectId(eventId))

// Stripe timestamps are Unix seconds.
const MS_PER_SECOND = 1000

// Pinned so a period end in these fixtures stays in the future: a renewal never
// moves tokenResetAt into the past.
const NOW = new Date('2026-12-01T00:00:00Z')

function makeRequest(body = '{}', sig = 'valid-sig'): NextRequest {
  return new NextRequest('http://localhost/api/stripe/webhook', {
    method: 'POST',
    body,
    headers: { 'stripe-signature': sig },
  })
}

describe('POST /api/stripe/webhook', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ledger.length = 0
    listed.length = 0
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(NOW)
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  // An account linked to the customer, and its subscription at Stripe as the event says.
  function subscriptionUpdated(plan: string | null, subscription: Record<string, unknown>): void {
    const object = { id: 'sub_123', customer: 'cus_abc', ...subscription }
    mockWhereSelect.mockReturnValueOnce({ limit: vi.fn().mockResolvedValue([{ plan }]) })
    listed.push(object)
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'customer.subscription.updated',
      data: { object },
    })
  }

  it('returns 400 when stripe-signature header is missing', async () => {
    const req = new NextRequest('http://localhost/api/stripe/webhook', {
      method: 'POST',
      body: '{}',
    })
    const res = await POST(req)
    expect(res.status).toBe(400)
  })

  it('returns 400 when signature verification fails', async () => {
    mockConstructEvent.mockImplementationOnce(() => {
      throw new Error('Invalid signature')
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(400)
  })

  it('handles checkout.session.completed subscription — sets tier plan and credits tokens', async () => {
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'checkout.session.completed',
      data: {
        object: {
          client_reference_id: 'user-123',
          customer: 'cus_abc',
          mode: 'subscription',
          payment_status: 'paid',
          subscription: 'sub_123',
          metadata: { tier: 'pro', credits: '1500' },
        },
      },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockUpdate).toHaveBeenCalled()
    expect(mockSetUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ plan: 'pro', stripeCustomerId: 'cus_abc' }),
    )
    expect(mockInsert).toHaveBeenCalled()
    expect(mockValuesInsert).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-123', type: 'monthly_grant', amount: 1500 }),
    )
    expect(mockLoggerWarn).not.toHaveBeenCalled()
  })

  it('handles checkout.session.completed subscription — starter tier', async () => {
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'checkout.session.completed',
      data: {
        object: {
          client_reference_id: 'user-123',
          customer: 'cus_abc',
          mode: 'subscription',
          payment_status: 'paid',
          subscription: 'sub_123',
          metadata: { tier: 'starter', credits: '200' },
        },
      },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockSetUpdate).toHaveBeenCalledWith(expect.objectContaining({ plan: 'starter' }))
    expect(mockValuesInsert).toHaveBeenCalledWith(
      expect.objectContaining({ amount: 200, type: 'monthly_grant' }),
    )
  })

  it('handles checkout.session.completed pack payment — credits tokens as purchase', async () => {
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'checkout.session.completed',
      data: {
        object: {
          client_reference_id: 'user-456',
          customer: null,
          mode: 'payment',
          payment_status: 'paid',
          subscription: null,
          metadata: { pack: 'medium', credits: '300' },
        },
      },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockInsert).toHaveBeenCalled()
    expect(mockValuesInsert).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-456', type: 'purchase', amount: 300 }),
    )
  })

  it('handles checkout.session.completed — skips when no client_reference_id', async () => {
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'checkout.session.completed',
      data: {
        object: {
          client_reference_id: null,
          customer: 'cus_abc',
          mode: 'subscription',
          payment_status: 'paid',
          metadata: { tier: 'pro', credits: '1500' },
        },
      },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  function completed(object: Record<string, unknown>): void {
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'checkout.session.completed',
      data: { object: { client_reference_id: 'user-123', payment_status: 'paid', ...object } },
    })
  }

  it('checkout subscription without a customer or subscription id sets only the plan', async () => {
    completed({
      customer: null,
      mode: 'subscription',
      subscription: null,
      metadata: { tier: 'pro' },
    })
    expect((await POST(makeRequest())).status).toBe(200)
    expect(mockSetUpdate).toHaveBeenCalledWith({ plan: 'pro' })
    expect(mockRetrieveSubscription).not.toHaveBeenCalled()
  })

  it('checkout subscription whose Stripe subscription has no period end keeps the reset date', async () => {
    mockRetrieveSubscription.mockResolvedValueOnce({ status: 'active', items: { data: [] } })
    completed({
      customer: 'cus_abc',
      mode: 'subscription',
      subscription: 'sub_1',
      metadata: { tier: 'pro' },
    })
    await POST(makeRequest())
    expect(mockSetUpdate).toHaveBeenCalledWith({ plan: 'pro', stripeCustomerId: 'cus_abc' })
  })

  // Checkout only ever sets starter, growth or pro; `comped` is granted in-app,
  // never bought, and the rest are no tier at all (#565).
  it.each(['x', 'comped', 'constructor', '__proto__', 'Pro'])(
    'checkout subscription with the unknown tier %j writes nothing and is acknowledged',
    async (tier) => {
      completed({
        customer: 'cus_abc',
        mode: 'subscription',
        subscription: 'sub_123',
        metadata: { tier, credits: '1500' },
      })
      const res = await POST(makeRequest())
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ received: true })
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockInsert).not.toHaveBeenCalled()
      expect(mockRetrieveSubscription).not.toHaveBeenCalled()
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        { event: 'stripe_unknown_tier', tier, stripeEventId: expect.any(String) },
        expect.any(String),
      )
    },
  )

  it.each(['constructor', 'toString', '__proto__'])(
    'invoice.paid for the unknown plan %j credits nothing and is logged',
    async (plan) => {
      mockWhereSelect.mockReturnValueOnce({
        limit: vi.fn().mockResolvedValue([{ id: 'user-123', plan }]),
      })
      mockConstructEvent.mockReturnValueOnce({
        id: 'evt_test',
        type: 'invoice.paid',
        data: {
          object: {
            customer: 'cus_abc',
            billing_reason: 'subscription_cycle',
            subscription: 'sub_123',
          },
        },
      })
      expect((await POST(makeRequest())).status).toBe(200)
      expect(mockInsert).not.toHaveBeenCalled()
      expect(mockUpdate).not.toHaveBeenCalled()
      expect(mockLoggerWarn).toHaveBeenCalledWith(
        { event: 'stripe_unknown_plan', plan, stripeEventId: 'evt_test' },
        expect.any(String),
      )
    },
  )

  it.each([
    ['subscription without metadata', { mode: 'subscription' }],
    ['subscription metadata without a tier', { mode: 'subscription', metadata: {} }],
    ['payment without metadata', { mode: 'payment' }],
    ['payment with a non-positive credit count', { mode: 'payment', metadata: { credits: '0' } }],
    ['payment with a non-numeric credit count', { mode: 'payment', metadata: { credits: 'x' } }],
    ['another mode', { mode: 'setup', metadata: { tier: 'pro', credits: '5' } }],
  ])('checkout %s changes nothing', async (_label, object) => {
    completed(object)
    expect((await POST(makeRequest())).status).toBe(200)
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('invoice.paid for a plan with no credit grant credits nothing', async () => {
    mockWhereSelect.mockReturnValueOnce({
      limit: vi.fn().mockResolvedValue([{ id: 'user-123', plan: 'legacy' }]),
    })
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'invoice.paid',
      data: {
        object: {
          customer: 'cus_abc',
          billing_reason: 'subscription_cycle',
          subscription: 'sub_123',
        },
      },
    })
    expect((await POST(makeRequest())).status).toBe(200)
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('invoice.paid with no period end on the subscription leaves the reset date alone', async () => {
    mockWhereSelect.mockReturnValueOnce({
      limit: vi.fn().mockResolvedValue([{ id: 'user-123', plan: 'growth' }]),
    })
    mockRetrieveSubscription.mockResolvedValueOnce({ items: { data: [] } })
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'invoice.paid',
      data: {
        object: {
          customer: 'cus_abc',
          billing_reason: 'subscription_cycle',
          subscription: 'sub_123',
        },
      },
    })
    await POST(makeRequest())
    expect(mockInsert).toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('subscription.updated with no price at all changes nothing while active', async () => {
    subscriptionUpdated('pro', { status: 'active', items: { data: [] } })
    await POST(makeRequest())
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('handles invoice.paid — credits monthly_grant for active subscriber', async () => {
    mockWhereSelect.mockReturnValueOnce({
      limit: vi.fn().mockResolvedValue([{ id: 'user-123', plan: 'growth' }]),
    })
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'invoice.paid',
      data: {
        object: {
          customer: 'cus_abc',
          billing_reason: 'subscription_cycle',
          subscription: 'sub_123',
        },
      },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockInsert).toHaveBeenCalled()
    expect(mockValuesInsert).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-123', type: 'monthly_grant', amount: 600 }),
    )
  })

  it('handles invoice.paid — resets tokenResetAt from parent.subscription_details (current shape)', async () => {
    mockWhereSelect.mockReturnValueOnce({
      limit: vi.fn().mockResolvedValue([{ id: 'user-123', plan: 'growth' }]),
    })
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'invoice.paid',
      data: {
        object: {
          customer: 'cus_abc',
          billing_reason: 'subscription_cycle',
          parent: {
            type: 'subscription_details',
            subscription_details: { subscription: 'sub_456' },
          },
        },
      },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockRetrieveSubscription).toHaveBeenCalledWith('sub_456')
    expect(mockSetUpdate).toHaveBeenCalledWith({
      tokenResetAt: new Date(1800000000 * MS_PER_SECOND),
    })
  })

  it('handles invoice.paid — reads an expanded subscription object in parent.subscription_details', async () => {
    mockWhereSelect.mockReturnValueOnce({
      limit: vi.fn().mockResolvedValue([{ id: 'user-123', plan: 'growth' }]),
    })
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'invoice.paid',
      data: {
        object: {
          customer: 'cus_abc',
          billing_reason: 'subscription_cycle',
          parent: {
            type: 'subscription_details',
            subscription_details: { subscription: { id: 'sub_789' } },
          },
        },
      },
    })
    await POST(makeRequest())
    expect(mockRetrieveSubscription).toHaveBeenCalledWith('sub_789')
  })

  it('handles invoice.paid — legacy top-level subscription still resets tokenResetAt', async () => {
    mockWhereSelect.mockReturnValueOnce({
      limit: vi.fn().mockResolvedValue([{ id: 'user-123', plan: 'growth' }]),
    })
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'invoice.paid',
      data: {
        object: {
          customer: 'cus_abc',
          billing_reason: 'subscription_cycle',
          subscription: 'sub_123',
          parent: null,
        },
      },
    })
    await POST(makeRequest())
    expect(mockRetrieveSubscription).toHaveBeenCalledWith('sub_123')
  })

  it('handles invoice.paid — no subscription reference credits without retrieving', async () => {
    mockWhereSelect.mockReturnValueOnce({
      limit: vi.fn().mockResolvedValue([{ id: 'user-123', plan: 'growth' }]),
    })
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'invoice.paid',
      data: { object: { customer: 'cus_abc', billing_reason: 'subscription_cycle', parent: null } },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockValuesInsert).toHaveBeenCalled()
    expect(mockRetrieveSubscription).not.toHaveBeenCalled()
  })

  it('handles invoice.paid — skips when user has no plan', async () => {
    mockWhereSelect.mockReturnValueOnce({
      limit: vi.fn().mockResolvedValue([{ id: 'user-123', plan: null }]),
    })
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'invoice.paid',
      data: {
        object: { customer: 'cus_abc', billing_reason: 'subscription_cycle', subscription: null },
      },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('handles customer.subscription.deleted — sets plan to null', async () => {
    mockWhereSelect.mockReturnValueOnce({
      limit: vi.fn().mockResolvedValue([{ plan: 'pro' }]),
    })
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'customer.subscription.deleted',
      data: { object: { id: 'sub_123', customer: 'cus_abc', status: 'canceled' } },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockSetUpdate).toHaveBeenCalledWith({ plan: null })
  })

  it('handles customer.subscription.updated with active status and known price — sets tier', async () => {
    subscriptionUpdated(null, {
      status: 'active',
      items: { data: [{ price: { id: 'price_growth' } }] },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockSetUpdate).toHaveBeenCalledWith({ plan: 'growth' })
  })

  it('handles customer.subscription.updated with active status and unknown price — no update', async () => {
    subscriptionUpdated('pro', {
      status: 'active',
      items: { data: [{ price: { id: 'price_unknown' } }] },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('handles customer.subscription.updated with past_due — sets plan to null', async () => {
    subscriptionUpdated('pro', {
      status: 'past_due',
      items: { data: [{ price: { id: 'price_pro' } }] },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockSetUpdate).toHaveBeenCalledWith({ plan: null })
  })

  it('handles customer.subscription.updated with canceled — sets plan to null', async () => {
    subscriptionUpdated('pro', {
      status: 'canceled',
      items: { data: [{ price: { id: 'price_pro' } }] },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockSetUpdate).toHaveBeenCalledWith({ plan: null })
  })

  it('handles customer.subscription.updated with paused — sets plan to null', async () => {
    subscriptionUpdated('pro', {
      status: 'paused',
      items: { data: [{ price: { id: 'price_pro' } }] },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockSetUpdate).toHaveBeenCalledWith({ plan: null })
  })

  it('handles customer.subscription.updated with trialing — sets tier', async () => {
    subscriptionUpdated(null, {
      status: 'trialing',
      items: { data: [{ price: { id: 'price_pro' } }] },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockSetUpdate).toHaveBeenCalledWith({ plan: 'pro' })
  })

  describe('a redelivered event credits at most once (#837)', () => {
    const subscriptionCheckout = (id: string): Record<string, unknown> => ({
      id,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: objectId(id),
          client_reference_id: 'user-123',
          customer: 'cus_abc',
          mode: 'subscription',
          payment_status: 'paid',
          subscription: 'sub_123',
          metadata: { tier: 'pro', credits: '1500' },
        },
      },
    })
    const packCheckout = (id: string): Record<string, unknown> => ({
      id,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: objectId(id),
          client_reference_id: 'user-456',
          customer: null,
          mode: 'payment',
          payment_status: 'paid',
          subscription: null,
          metadata: { pack: 'medium', credits: '300' },
        },
      },
    })
    const invoicePaid = (id: string): Record<string, unknown> => ({
      id,
      type: 'invoice.paid',
      data: {
        object: {
          id: objectId(id),
          customer: 'cus_abc',
          billing_reason: 'subscription_cycle',
          subscription: 'sub_123',
        },
      },
    })

    function subscriber(): void {
      mockWhereSelect.mockReturnValue({
        limit: vi.fn().mockResolvedValue([{ id: 'user-123', plan: 'growth' }]),
      })
    }

    afterEach(() => {
      mockWhereSelect.mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
    })

    it.each([
      ['a subscription checkout', subscriptionCheckout],
      ['a pack checkout', packCheckout],
      ['a paid invoice', invoicePaid],
    ])('%s delivered twice writes one credit row', async (_label, make) => {
      subscriber()
      mockConstructEvent.mockReturnValue(make('evt_same'))
      expect((await POST(makeRequest())).status).toBe(200)
      expect((await POST(makeRequest())).status).toBe(200)
      expect(ledger).toHaveLength(1)
    })

    it.each([
      ['a subscription checkout', subscriptionCheckout],
      ['a pack checkout', packCheckout],
      ['a paid invoice', invoicePaid],
    ])('two events for %s write one credit row', async (_label, make) => {
      subscriber()
      mockConstructEvent
        .mockReturnValueOnce(make('evt_same'))
        .mockReturnValueOnce({ ...make('evt_same'), id: 'evt_twin' })
      await POST(makeRequest())
      await POST(makeRequest())
      expect(ledger).toHaveLength(1)
    })

    it.each([
      ['subscription checkouts', subscriptionCheckout],
      ['pack checkouts', packCheckout],
      ['paid invoices', invoicePaid],
    ])('two different %s credit twice', async (_label, make) => {
      subscriber()
      mockConstructEvent.mockReturnValueOnce(make('evt_a')).mockReturnValueOnce(make('evt_b'))
      await POST(makeRequest())
      await POST(makeRequest())
      expect(ledger).toHaveLength(2)
    })
  })

  // Owner ruling 2026-12-19: a new subscription paid for one period, so it
  // gets one period's grant, whichever of checkout.session.completed and its
  // first invoice.paid Stripe delivers first. Checkout owns the first period;
  // invoice.paid owns the renewals.
  describe('the first period credits exactly once', () => {
    const PERIOD_END = 1800000000

    const checkout = (id: string, tier = 'pro'): Record<string, unknown> => ({
      id,
      type: 'checkout.session.completed',
      data: {
        object: {
          id: objectId(id),
          client_reference_id: 'user-123',
          customer: 'cus_abc',
          mode: 'subscription',
          payment_status: 'paid',
          subscription: 'sub_123',
          metadata: { tier },
        },
      },
    })
    const invoice = (
      id: string,
      billingReason: string | null,
      lines?: readonly Record<string, unknown>[],
    ): Record<string, unknown> => ({
      id,
      type: 'invoice.paid',
      data: {
        object: {
          id: objectId(id),
          customer: 'cus_abc',
          billing_reason: billingReason,
          ...(lines ? { lines: { data: lines } } : {}),
          parent: {
            type: 'subscription_details',
            subscription_details: { subscription: 'sub_123' },
          },
        },
      },
    })

    function account(row: { id: string; plan: string | null } | undefined): void {
      mockWhereSelect.mockReturnValue({
        limit: vi.fn().mockResolvedValue(row ? [row] : []),
      })
    }

    function liveSubscription(status: string, priceId?: string, periodEnd = PERIOD_END): void {
      mockRetrieveSubscription.mockResolvedValue({
        status,
        customer: 'cus_abc',
        items: {
          data: [{ current_period_end: periodEnd, ...(priceId ? { price: { id: priceId } } : {}) }],
        },
      })
    }

    // An invoice line as the pinned API version shapes it.
    const pricedLine = (price: string | { id: string }): Record<string, unknown> => ({
      pricing: { type: 'price_details', price_details: { price, product: 'prod_x' } },
    })

    async function deliver(...events: Record<string, unknown>[]): Promise<void> {
      for (const event of events) {
        mockConstructEvent.mockReturnValueOnce(event)
        expect((await POST(makeRequest())).status).toBe(200)
      }
    }

    afterEach(() => {
      mockWhereSelect.mockReturnValue({ limit: vi.fn().mockResolvedValue([]) })
      mockRetrieveSubscription.mockResolvedValue({
        status: 'active',
        items: { data: [{ current_period_end: PERIOD_END }] },
      })
    })

    it('checkout, then its first invoice: one grant, from the checkout', async () => {
      account({ id: 'user-123', plan: 'pro' })
      await deliver(checkout('evt_checkout'), invoice('evt_first_invoice', 'subscription_create'))
      expect(ledger).toEqual([
        {
          id: checkoutCredit('evt_checkout'),
          userId: 'user-123',
          type: 'monthly_grant',
          amount: 1500,
        },
      ])
    })

    it.each([
      ['no account linked to the customer yet', undefined],
      ['an account with no plan yet', { id: 'user-123', plan: null }],
      ['an account still on an older plan', { id: 'user-123', plan: 'starter' }],
    ])(
      'the first invoice before its checkout, %s: one grant at the bought tier',
      async (_l, row) => {
        account(row)
        await deliver(invoice('evt_first_invoice', 'subscription_create'), checkout('evt_checkout'))
        expect(ledger).toHaveLength(1)
        expect(ledger[0]).toMatchObject({ userId: 'user-123', type: 'monthly_grant', amount: 1500 })
      },
    )

    it('resends of both events, in any order, still credit the first period once', async () => {
      account({ id: 'user-123', plan: 'pro' })
      await deliver(
        invoice('evt_first_invoice', 'subscription_create'),
        checkout('evt_checkout'),
        invoice('evt_first_invoice', 'subscription_create'),
        checkout('evt_checkout'),
        invoice('evt_first_invoice', 'subscription_create'),
      )
      expect(ledger).toHaveLength(1)
      expect(ledger[0]!.id).toBe(checkoutCredit('evt_checkout'))
    })

    it('a renewal after the first period still credits, once per renewal', async () => {
      account({ id: 'user-123', plan: 'pro' })
      await deliver(
        checkout('evt_checkout'),
        invoice('evt_first_invoice', 'subscription_create'),
        invoice('evt_renewal', 'subscription_cycle'),
        invoice('evt_renewal', 'subscription_cycle'),
      )
      expect(ledger.map((row) => [row.id, row.amount])).toEqual([
        [checkoutCredit('evt_checkout'), 1500],
        [renewalCredit('evt_renewal'), 1500],
      ])
      expect(mockSetUpdate).toHaveBeenLastCalledWith({
        tokenResetAt: new Date(PERIOD_END * MS_PER_SECOND),
      })
    })

    // A plan change's proration invoice, a manual invoice and the rest are not
    // a new period: the new tier's grant arrives with the next renewal.
    it.each(['subscription_create', 'subscription_update', 'manual', 'subscription_threshold'])(
      'an invoice paid for the billing reason %j credits and writes nothing',
      async (billingReason) => {
        account({ id: 'user-123', plan: 'pro' })
        await deliver(invoice('evt_invoice', billingReason))
        expect(ledger).toEqual([])
        expect(mockUpdate).not.toHaveBeenCalled()
        expect(mockRetrieveSubscription).not.toHaveBeenCalled()
        expect(mockLoggerInfo).toHaveBeenCalledWith(
          { event: 'stripe_invoice_not_credited', billingReason, stripeEventId: 'evt_invoice' },
          expect.any(String),
        )
        expect(mockLoggerWarn).not.toHaveBeenCalled()
      },
    )

    // No reason, or the legacy catch-all `subscription`, may be a renewal the
    // webhook cannot recognise: worth a warning, not a quiet info line.
    it.each([null, 'subscription'])(
      'an invoice paid for the billing reason %j credits nothing and warns',
      async (billingReason) => {
        account({ id: 'user-123', plan: 'pro' })
        await deliver(invoice('evt_invoice', billingReason))
        expect(ledger).toEqual([])
        expect(mockUpdate).not.toHaveBeenCalled()
        expect(mockLoggerWarn).toHaveBeenCalledWith(
          { event: 'stripe_invoice_not_credited', billingReason, stripeEventId: 'evt_invoice' },
          expect.any(String),
        )
        expect(mockLoggerInfo).not.toHaveBeenCalled()
      },
    )

    it('a late resend of an old checkout keeps the tier the subscription is on now', async () => {
      liveSubscription('active', 'price_starter')
      await deliver(checkout('evt_checkout', 'starter'))
      // Upgraded in the billing portal since; Stripe then resends the old event.
      liveSubscription('active', 'price_pro')
      await deliver(checkout('evt_checkout', 'starter'))
      expect(mockSetUpdate).toHaveBeenLastCalledWith({
        plan: 'pro',
        stripeCustomerId: 'cus_abc',
        tokenResetAt: new Date(PERIOD_END * MS_PER_SECOND),
      })
      expect(ledger.map((row) => row.amount)).toEqual([200])
    })

    it.each(['active', 'trialing'])(
      'a %s subscription on an unknown price takes the checkout tier',
      async (status) => {
        liveSubscription(status, 'price_unknown')
        await deliver(checkout('evt_checkout', 'growth'))
        expect(mockSetUpdate).toHaveBeenCalledWith(expect.objectContaining({ plan: 'growth' }))
      },
    )

    const INACTIVE = [
      'canceled',
      'past_due',
      'paused',
      'unpaid',
      'incomplete',
      'incomplete_expired',
    ]

    it.each(INACTIVE)(
      'a checkout whose subscription is %s sets no plan and links the customer only if none is',
      async (status) => {
        liveSubscription(status, 'price_pro')
        await deliver(checkout('evt_checkout'))
        expect(mockSetUpdate).toHaveBeenCalledTimes(1)
        expect(mockSetUpdate).toHaveBeenCalledWith({ stripeCustomerId: 'cus_abc' })
        expect(mockIsNull).toHaveBeenCalledWith('users.stripe_customer_id')
        expect(mockLoggerWarn).toHaveBeenCalledWith(
          { event: 'stripe_checkout_subscription_inactive', status, stripeEventId: 'evt_checkout' },
          expect.any(String),
        )
        // Paid for, so the first period is still credited (rule: payment status).
        expect(ledger).toHaveLength(1)
      },
    )

    it('a late resend after the subscription ended credits nothing more and sets no plan', async () => {
      liveSubscription('active', 'price_pro')
      await deliver(checkout('evt_checkout'))
      vi.clearAllMocks()
      liveSubscription('canceled', 'price_pro')
      await deliver(checkout('evt_checkout'))
      expect(mockSetUpdate).toHaveBeenCalledWith({ stripeCustomerId: 'cus_abc' })
      expect(mockSetUpdate).not.toHaveBeenCalledWith(expect.objectContaining({ plan: 'pro' }))
      expect(ledger).toHaveLength(1)
    })

    it('a checkout with no customer on an inactive subscription writes nothing', async () => {
      liveSubscription('canceled', 'price_pro')
      completed({
        customer: null,
        mode: 'subscription',
        subscription: 'sub_123',
        metadata: { tier: 'pro' },
      })
      expect((await POST(makeRequest())).status).toBe(200)
      expect(mockUpdate).not.toHaveBeenCalled()
    })

    describe('the checkout credit follows the payment status', () => {
      const withPayment = (
        event: Record<string, unknown>,
        paymentStatus: string,
      ): Record<string, unknown> => {
        const data = event.data as { object: Record<string, unknown> }
        return { ...event, data: { object: { ...data.object, payment_status: paymentStatus } } }
      }
      const pack = (id: string): Record<string, unknown> => ({
        id,
        type: 'checkout.session.completed',
        data: {
          object: {
            id: objectId(id),
            client_reference_id: 'user-123',
            customer: null,
            mode: 'payment',
            subscription: null,
            metadata: { pack: 'medium', credits: '300' },
          },
        },
      })

      it.each([
        ['a subscription', (): Record<string, unknown> => checkout('evt_checkout')],
        ['a pack', (): Record<string, unknown> => pack('evt_checkout')],
      ])('%s checkout that is unpaid credits nothing and warns', async (_l, make) => {
        await deliver(withPayment(make(), 'unpaid'))
        expect(ledger).toEqual([])
        expect(mockLoggerWarn).toHaveBeenCalledWith(
          {
            event: 'stripe_checkout_unpaid',
            paymentStatus: 'unpaid',
            stripeEventId: 'evt_checkout',
          },
          expect.any(String),
        )
      })

      it('an unpaid checkout on an active subscription links the customer and sets no plan', async () => {
        liveSubscription('active', 'price_pro')
        await deliver(withPayment(checkout('evt_checkout'), 'unpaid'))
        expect(mockSetUpdate.mock.calls).toEqual([[{ stripeCustomerId: 'cus_abc' }]])
      })

      it('an unpaid checkout on an inactive subscription links the customer and credits nothing', async () => {
        liveSubscription('incomplete', 'price_pro')
        await deliver(withPayment(checkout('evt_checkout'), 'unpaid'))
        expect(mockSetUpdate).toHaveBeenCalledWith({ stripeCustomerId: 'cus_abc' })
        expect(ledger).toEqual([])
      })

      it.each([
        ['a subscription', (): Record<string, unknown> => checkout('evt_checkout'), 1500],
        ['a pack', (): Record<string, unknown> => pack('evt_checkout'), 300],
      ])('%s checkout with no payment required credits', async (_l, make, amount) => {
        await deliver(withPayment(make(), 'no_payment_required'))
        expect(ledger.map((row) => row.amount)).toEqual([amount])
      })
    })

    // A renewal credits the tier the subscription is billed at now, so neither a
    // plan cleared by past_due nor a stale plan decides the amount.
    describe('a renewal credits the tier the subscription is billed at', () => {
      it('past_due cleared the plan, then the retried renewal is paid: one grant at the price tier', async () => {
        account({ id: 'user-123', plan: null })
        liveSubscription('active', 'price_growth')
        await deliver(
          invoice('evt_retried_renewal', 'subscription_cycle'),
          invoice('evt_retried_renewal', 'subscription_cycle'),
        )
        expect(ledger.map((row) => [row.id, row.amount])).toEqual([
          [renewalCredit('evt_retried_renewal'), 600],
        ])
        expect(mockSetUpdate).toHaveBeenCalledWith({
          tokenResetAt: new Date(PERIOD_END * MS_PER_SECOND),
        })
      })

      it('a stale plan on the account follows the newer price', async () => {
        account({ id: 'user-123', plan: 'starter' })
        liveSubscription('active', 'price_pro')
        await deliver(invoice('evt_renewal', 'subscription_cycle'))
        expect(ledger.map((row) => row.amount)).toEqual([1500])
      })

      it('an unknown price falls back to the plan on the account', async () => {
        account({ id: 'user-123', plan: 'growth' })
        liveSubscription('active', 'price_unknown')
        await deliver(invoice('evt_renewal', 'subscription_cycle'))
        expect(ledger.map((row) => row.amount)).toEqual([600])
      })

      it('no price tier and no plan: credits nothing, writes nothing, warns', async () => {
        account({ id: 'user-123', plan: null })
        liveSubscription('active', 'price_unknown')
        await deliver(invoice('evt_renewal', 'subscription_cycle'))
        expect(ledger).toEqual([])
        expect(mockUpdate).not.toHaveBeenCalled()
        expect(mockLoggerWarn).toHaveBeenCalledWith(
          { event: 'stripe_unknown_plan', plan: null, stripeEventId: 'evt_renewal' },
          expect.any(String),
        )
      })

      // A renewal invoice can be paid late (a retried card, an open invoice
      // settled by hand); it credits the tier it billed, not the one on now.
      it.each([
        ['a price id', [pricedLine('price_starter')]],
        ['an expanded price', [pricedLine({ id: 'price_starter' })]],
        ['the legacy line price', [{ price: { id: 'price_starter' } }]],
      ])(
        'a delayed starter renewal paid after an upgrade to pro credits starter (%s)',
        async (_l, lines) => {
          account({ id: 'user-123', plan: 'pro' })
          liveSubscription('active', 'price_pro')
          await deliver(invoice('evt_late_renewal', 'subscription_cycle', lines))
          expect(ledger.map((row) => row.amount)).toEqual([200])
        },
      )

      it('a line with no known price falls back to the subscription price', async () => {
        account({ id: 'user-123', plan: 'starter' })
        liveSubscription('active', 'price_growth')
        await deliver(
          invoice('evt_renewal', 'subscription_cycle', [pricedLine('price_unknown'), {}]),
        )
        expect(ledger.map((row) => row.amount)).toEqual([600])
      })

      it('a comped account keeps the comped grant whatever the price', async () => {
        account({ id: 'user-123', plan: 'comped' })
        liveSubscription('active', 'price_starter')
        await deliver(invoice('evt_renewal', 'subscription_cycle', [pricedLine('price_starter')]))
        expect(ledger.map((row) => row.amount)).toEqual([1500])
      })

      it('a renewal paid after the subscription ended still credits and keeps the reset date', async () => {
        const endedAt = NOW.getTime() / MS_PER_SECOND - 1
        account({ id: 'user-123', plan: null })
        liveSubscription('canceled', 'price_growth', endedAt)
        await deliver(
          invoice('evt_late_renewal', 'subscription_cycle', [pricedLine('price_growth')]),
        )
        expect(ledger.map((row) => row.amount)).toEqual([600])
        expect(mockUpdate).not.toHaveBeenCalled()
      })

      it('a period ending exactly now does not move the reset date', async () => {
        account({ id: 'user-123', plan: 'growth' })
        liveSubscription('active', 'price_growth', NOW.getTime() / MS_PER_SECOND)
        await deliver(invoice('evt_renewal', 'subscription_cycle'))
        expect(ledger).toHaveLength(1)
        expect(mockUpdate).not.toHaveBeenCalled()
      })

      it('no account for the customer: credits nothing and warns without naming it', async () => {
        account(undefined)
        mockRetrieveSubscription.mockResolvedValue({ metadata: {}, items: { data: [] } })
        await deliver(invoice('evt_renewal', 'subscription_cycle'))
        expect(ledger).toEqual([])
        expect(mockUpdate).not.toHaveBeenCalled()
        expect(mockLoggerWarn).toHaveBeenCalledWith(
          { event: 'stripe_invoice_no_account', stripeEventId: 'evt_renewal' },
          expect.any(String),
        )
      })
    })
  })

  it('ignores unhandled event types', async () => {
    mockConstructEvent.mockReturnValueOnce({
      id: 'evt_test',
      type: 'payment_intent.succeeded',
      data: { object: {} },
    })
    const res = await POST(makeRequest())
    expect(res.status).toBe(200)
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})
