import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'
import { auth } from '@/auth'

const mockSessionCreate = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ url: 'https://checkout.stripe.com/c/pay/cs_test' }),
)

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
  beforeEach(() => vi.clearAllMocks())

  it('returns 401 when there is no session', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const res = await POST(makeRequest({ type: 'pack', pack: 'small' }))
    expect(res.status).toBe(401)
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
