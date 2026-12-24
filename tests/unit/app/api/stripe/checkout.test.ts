import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { auth } from '@/auth'

const mockSessionCreate = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/cs_test' }),
)
const { mockLimit, mockReportError, mockLoadPerson, mockOpenSubscription } = vi.hoisted(() => ({
  mockLimit: vi.fn(),
  mockReportError: vi.fn(),
  mockLoadPerson: vi.fn(),
  mockOpenSubscription: vi.fn(),
}))

// The real guard runs; only the Upstash client and the reporting seam are faked.
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/report-error', () => ({ reportError: mockReportError }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123', email: 'a@example.com' } }),
}))

vi.mock('@/lib/stripe', () => ({
  stripe: { checkout: { sessions: { create: mockSessionCreate } } },
}))

// Which subscription checkout opens is decided there (its own tests run it
// against a Stripe with state); here only what the route passes and answers.
vi.mock('@/server/stripe-person', () => ({ loadStripePerson: mockLoadPerson }))
vi.mock('@/server/subscription-checkout', () => ({
  openSubscriptionCheckout: mockOpenSubscription,
}))

vi.mock('@/env', () => ({
  env: {
    NEXT_PUBLIC_APP_URL: 'https://app.example.com',
    STRIPE_PRICE_ID_STARTER: 'price_starter',
    STRIPE_PRICE_ID_GROWTH: 'price_growth',
    STRIPE_PRICE_ID_PRO: 'price_pro',
    STRIPE_PACK_PRICE_ID_SMALL: 'price_small',
    STRIPE_PACK_PRICE_ID_MEDIUM: 'price_medium',
    STRIPE_PACK_PRICE_ID_LARGE: 'price_large',
  },
}))

import { POST } from '@/app/api/stripe/checkout/route'

const PERSON = { id: 'user-123', email: 'row@example.com', stripeCustomerId: 'cus_row' }

function makeRequest(body: unknown): NextRequest {
  return new NextRequest('http://localhost/api/stripe/checkout', {
    method: 'POST',
    body: JSON.stringify(body),
  })
}

describe('POST /api/stripe/checkout', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLimit.mockResolvedValue({ success: true })
    mockLoadPerson.mockResolvedValue(PERSON)
    mockOpenSubscription.mockResolvedValue({
      status: 'open',
      url: 'https://checkout.stripe.com/c/pay/cs_sub',
    })
  })

  it('returns 401 when there is no session', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const res = await POST(makeRequest({ type: 'pack', pack: 'small' }))
    expect(res.status).toBe(401)
    expect(mockSessionCreate).not.toHaveBeenCalled()
    expect(mockLimit).not.toHaveBeenCalled()
  })

  it('returns 401 when the session has no user id', async () => {
    vi.mocked(auth).mockResolvedValueOnce({ user: { email: 'a@example.com' } } as never)
    const res = await POST(makeRequest({ type: 'pack', pack: 'small' }))
    expect(res.status).toBe(401)
    expect(mockLimit).not.toHaveBeenCalled()
    expect(mockSessionCreate).not.toHaveBeenCalled()
  })

  it('rate-limits per signed-in user', async () => {
    await POST(makeRequest({ type: 'pack', pack: 'small' }))
    expect(mockLimit).toHaveBeenCalledTimes(1)
    expect(mockLimit).toHaveBeenCalledWith('user-123')
  })

  it('returns 429 and creates no Stripe session when over the limit', async () => {
    mockLimit.mockResolvedValueOnce({ success: false })
    const res = await POST(makeRequest({ type: 'pack', pack: 'small' }))
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ error: 'Rate limited' })
    expect(mockSessionCreate).not.toHaveBeenCalled()
  })

  it('fails CLOSED when the limiter is unreachable: 503, reported, no Stripe session', async () => {
    const outage = new Error('upstash down')
    mockLimit.mockRejectedValueOnce(outage)
    const res = await POST(makeRequest({ type: 'subscription', tier: 'pro' }))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Service unavailable, try again' })
    expect(mockReportError).toHaveBeenCalledWith(outage)
    expect(mockOpenSubscription).not.toHaveBeenCalled()
  })

  // @upstash/ratelimit resolves a timeout as allowed; checkout must still refuse.
  it('fails CLOSED when the limiter times out: 503, no Stripe session', async () => {
    mockLimit.mockResolvedValueOnce({ success: true, reason: 'timeout' })
    const res = await POST(makeRequest({ type: 'pack', pack: 'medium' }))
    expect(res.status).toBe(503)
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockSessionCreate).not.toHaveBeenCalled()
  })

  it('returns 400 for an invalid body', async () => {
    const res = await POST(makeRequest({ type: 'subscription', tier: 'platinum' }))
    expect(res.status).toBe(400)
    expect(mockSessionCreate).not.toHaveBeenCalled()
  })

  it.each(['', 'not json', '{"type":'])('returns 400 for the body %j', async (body) => {
    const res = await POST(
      new NextRequest('http://localhost/api/stripe/checkout', { method: 'POST', body }),
    )
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'Invalid request' })
    expect(mockSessionCreate).not.toHaveBeenCalled()
    expect(mockOpenSubscription).not.toHaveBeenCalled()
  })

  it("opens a card-only subscription checkout for the signed-in person's own row", async () => {
    const res = await POST(
      makeRequest({ type: 'subscription', tier: 'growth', customer: 'cus_other', userId: 'x' }),
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_sub' })
    expect(mockLoadPerson).toHaveBeenCalledExactlyOnceWith('user-123')
    expect(mockOpenSubscription).toHaveBeenCalledExactlyOnceWith(PERSON, {
      allowed_payment_method_types: ['card'],
      success_url: 'https://app.example.com/tokens?success=1',
      cancel_url: 'https://app.example.com/tokens?canceled=1',
      line_items: [{ price: 'price_growth', quantity: 1 }],
      metadata: { tier: 'growth', credits: '600' },
    })
    expect(mockSessionCreate).not.toHaveBeenCalled()
  })

  it('answers 409 and no address to a person who has a subscription', async () => {
    mockOpenSubscription.mockResolvedValueOnce({ status: 'subscribed' })
    const res = await POST(makeRequest({ type: 'subscription', tier: 'pro' }))
    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'Already subscribed' })
  })

  it('answers 503 and no address when the checkout could not be opened safely', async () => {
    mockOpenSubscription.mockResolvedValueOnce({ status: 'unavailable' })
    const res = await POST(makeRequest({ type: 'subscription', tier: 'pro' }))
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Service unavailable, try again' })
  })

  it('returns 401 when the signed-in user has no row', async () => {
    mockLoadPerson.mockResolvedValueOnce(null)
    const res = await POST(makeRequest({ type: 'subscription', tier: 'pro' }))
    expect(res.status).toBe(401)
    expect(mockOpenSubscription).not.toHaveBeenCalled()
  })

  it('sends no customer_email when the session has none', async () => {
    vi.mocked(auth).mockResolvedValueOnce({ user: { id: 'user-123' } } as never)
    const res = await POST(makeRequest({ type: 'pack', pack: 'small' }))
    expect(res.status).toBe(200)
    expect(mockSessionCreate).toHaveBeenCalledWith(
      expect.objectContaining({ customer_email: undefined }),
    )
  })

  it('creates a card-only payment session for a pack', async () => {
    const res = await POST(makeRequest({ type: 'pack', pack: 'large' }))
    expect(res.status).toBe(200)
    expect(mockSessionCreate).toHaveBeenCalledWith({
      allowed_payment_method_types: ['card'],
      success_url: 'https://app.example.com/tokens?success=1',
      cancel_url: 'https://app.example.com/tokens?canceled=1',
      client_reference_id: 'user-123',
      customer_email: 'a@example.com',
      mode: 'payment',
      line_items: [{ price: 'price_large', quantity: 1 }],
      metadata: { pack: 'large', credits: '750' },
    })
    // A subscriber buys a pack like anybody else.
    expect(mockOpenSubscription).not.toHaveBeenCalled()
  })

  // API 2026-09-30.endive removed `payment_method_types` from Checkout
  // Session creation; sending it is a 400.
  it('never sends the removed payment_method_types param', async () => {
    await POST(makeRequest({ type: 'subscription', tier: 'starter' }))
    await POST(makeRequest({ type: 'pack', pack: 'small' }))
    expect(mockOpenSubscription.mock.calls[0]?.[1]).not.toHaveProperty('payment_method_types')
    expect(mockSessionCreate.mock.calls[0]?.[0]).not.toHaveProperty('payment_method_types')
  })
})
