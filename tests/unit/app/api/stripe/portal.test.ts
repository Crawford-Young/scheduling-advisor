import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockWhereSelect = vi.hoisted(() =>
  vi.fn().mockResolvedValue([{ stripeCustomerId: 'cus_123' }]),
)
const mockFromSelect = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhereSelect }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFromSelect }))

const mockPortalCreate = vi.hoisted(() =>
  vi.fn().mockResolvedValue({ url: 'https://billing.stripe.com/session/abc' }),
)
const { mockLimit, mockReportError } = vi.hoisted(() => ({
  mockLimit: vi.fn(),
  mockReportError: vi.fn(),
}))

// The real guard runs; only the Upstash client and the reporting seam are faked.
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/report-error', () => ({ reportError: mockReportError }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))

vi.mock('@/db', () => ({
  db: { select: mockSelect },
}))

vi.mock('@/db/schema', () => ({ users: {} }))

vi.mock('@/lib/stripe', () => ({
  stripe: {
    billingPortal: {
      sessions: { create: mockPortalCreate },
    },
  },
}))

vi.mock('@/env', () => ({
  env: { NEXT_PUBLIC_APP_URL: 'https://app.example.com' },
}))

import { POST } from '@/app/api/stripe/portal/route'

describe('POST /api/stripe/portal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLimit.mockResolvedValue({ success: true })
  })

  it('rate-limits per signed-in user', async () => {
    await POST()
    expect(mockLimit).toHaveBeenCalledTimes(1)
    expect(mockLimit).toHaveBeenCalledWith('user-123')
  })

  it('returns 429 and creates no portal session when over the limit', async () => {
    mockLimit.mockResolvedValueOnce({ success: false })
    const res = await POST()
    expect(res.status).toBe(429)
    expect(await res.json()).toEqual({ error: 'Rate limited' })
    expect(mockSelect).not.toHaveBeenCalled()
    expect(mockPortalCreate).not.toHaveBeenCalled()
  })

  it('fails CLOSED when the limiter is unreachable: 503, reported, no portal session', async () => {
    const outage = new Error('upstash down')
    mockLimit.mockRejectedValueOnce(outage)
    const res = await POST()
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Service unavailable, try again' })
    expect(mockReportError).toHaveBeenCalledWith(outage)
    expect(mockPortalCreate).not.toHaveBeenCalled()
  })

  // @upstash/ratelimit resolves a timeout as allowed; the portal must still refuse.
  it('fails CLOSED when the limiter times out: 503, no portal session', async () => {
    mockLimit.mockResolvedValueOnce({ success: true, reason: 'timeout' })
    const res = await POST()
    expect(res.status).toBe(503)
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(mockPortalCreate).not.toHaveBeenCalled()
  })

  it('returns portal URL for authenticated user with subscription', async () => {
    const res = await POST()
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body).toMatchObject({ url: 'https://billing.stripe.com/session/abc' })
    expect(mockPortalCreate).toHaveBeenCalledWith({
      customer: 'cus_123',
      return_url: 'https://app.example.com/tokens',
    })
  })

  it('returns 401 when unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const res = await POST()
    expect(res.status).toBe(401)
    expect(mockLimit).not.toHaveBeenCalled()
  })

  it('returns 400 when user has no Stripe customer id', async () => {
    mockWhereSelect.mockResolvedValueOnce([{ stripeCustomerId: null }])
    const res = await POST()
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body).toMatchObject({ error: 'No subscription found' })
  })

  it('returns 400 when user record not found', async () => {
    mockWhereSelect.mockResolvedValueOnce([])
    const res = await POST()
    expect(res.status).toBe(400)
  })
})
