import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { auth } from '@/auth'

const mockSessionCreate = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/cs_test' }),
)
const { mockLimit, mockReportError } = vi.hoisted(() => ({
  mockLimit: vi.fn(),
  mockReportError: vi.fn(),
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
    expect(mockSessionCreate).not.toHaveBeenCalled()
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

  it('creates a card-only subscription session for a tier', async () => {
    const res = await POST(makeRequest({ type: 'subscription', tier: 'growth' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ url: 'https://checkout.stripe.com/c/pay/cs_test' })
    expect(mockSessionCreate).toHaveBeenCalledWith({
      allowed_payment_method_types: ['card'],
      success_url: 'https://app.example.com/tokens?success=1',
      cancel_url: 'https://app.example.com/tokens?canceled=1',
      client_reference_id: 'user-123',
      customer_email: 'a@example.com',
      mode: 'subscription',
      line_items: [{ price: 'price_growth', quantity: 1 }],
      metadata: { tier: 'growth', credits: '600' },
    })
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
  })

  // API 2026-09-30.endive removed `payment_method_types` from Checkout
  // Session creation; sending it is a 400.
  it('never sends the removed payment_method_types param', async () => {
    await POST(makeRequest({ type: 'subscription', tier: 'starter' }))
    expect(mockSessionCreate.mock.calls[0]?.[0]).not.toHaveProperty('payment_method_types')
  })
})
