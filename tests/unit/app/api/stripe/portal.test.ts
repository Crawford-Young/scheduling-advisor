// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type Stripe from 'stripe'
import { FakeApiError, FakeStripe } from '../../../../mocks/fake-stripe'

const holder = vi.hoisted(() => ({ client: undefined as unknown as Stripe }))
const { mockLimit, mockReportError, mockLoadPerson } = vi.hoisted(() => ({
  mockLimit: vi.fn(),
  mockReportError: vi.fn(),
  mockLoadPerson: vi.fn(),
}))

// The real guard runs; only the Upstash client and the reporting seam are faked.
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: mockLimit } }))
vi.mock('@/lib/report-error', () => ({ reportError: mockReportError }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))

vi.mock('@/db', () => ({ db: {} }))

vi.mock('@/server/stripe-person', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/stripe-person')>()),
  loadStripePerson: mockLoadPerson,
}))

vi.mock('@/lib/stripe', () => ({
  get stripe() {
    return holder.client
  },
}))

vi.mock('@/env', () => ({
  env: { NEXT_PUBLIC_APP_URL: 'https://app.example.com' },
}))

import { POST } from '@/app/api/stripe/portal/route'

const EMAIL = 'person@example.com'
let fake: FakeStripe
let rowCustomer: string

/** The person's row holds this Stripe customer. */
function rowHolds(stripeCustomerId: string | null): void {
  mockLoadPerson.mockResolvedValue({ id: 'user-123', email: EMAIL, stripeCustomerId })
}

function portalCalls(): Readonly<Record<string, string>>[] {
  return fake.calls.filter((c) => c.path === 'billing_portal/sessions').map((c) => c.params)
}

describe('POST /api/stripe/portal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockLimit.mockResolvedValue({ success: true })
    fake = new FakeStripe()
    holder.client = fake.client
    rowCustomer = fake.addCustomer(EMAIL)
    rowHolds(rowCustomer)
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
    expect(mockLoadPerson).not.toHaveBeenCalled()
    expect(fake.calls).toEqual([])
  })

  it('fails CLOSED when the limiter is unreachable: 503, reported, no portal session', async () => {
    const outage = new Error('upstash down')
    mockLimit.mockRejectedValueOnce(outage)
    const res = await POST()
    expect(res.status).toBe(503)
    expect(await res.json()).toEqual({ error: 'Service unavailable, try again' })
    expect(mockReportError).toHaveBeenCalledWith(outage)
    expect(fake.calls).toEqual([])
  })

  // @upstash/ratelimit resolves a timeout as allowed; the portal must still refuse.
  it('fails CLOSED when the limiter times out: 503, no portal session', async () => {
    mockLimit.mockResolvedValueOnce({ success: true, reason: 'timeout' })
    const res = await POST()
    expect(res.status).toBe(503)
    expect(mockReportError).toHaveBeenCalledTimes(1)
    expect(fake.calls).toEqual([])
  })

  it("opens the portal of the row's customer, found by the session's user id", async () => {
    const res = await POST()
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      url: `https://billing.stripe.com/p/session/${rowCustomer}`,
    })
    expect(mockLoadPerson).toHaveBeenCalledExactlyOnceWith('user-123')
    expect(portalCalls()).toEqual([
      { customer: rowCustomer, return_url: 'https://app.example.com/tokens' },
    ])
  })

  // A renewal that failed clears the plan; what opens the portal is Stripe's list.
  it('opens the portal while the subscription is past due', async () => {
    fake.addSubscription(rowCustomer, 'past_due')
    expect((await POST()).status).toBe(200)
    expect(portalCalls()).toMatchObject([{ customer: rowCustomer }])
  })

  it('opens the portal of an older customer of theirs that has the subscription', async () => {
    const older = fake.addSession({ client_reference_id: 'user-123' })
    fake.pay(older.id, EMAIL)
    fake.addSubscription(rowCustomer, 'canceled')
    expect((await POST()).status).toBe(200)
    expect(portalCalls()).toMatchObject([{ customer: older.customer }])
  })

  it("prefers the row's customer when both have a subscription", async () => {
    fake.addSubscription(rowCustomer)
    fake.pay(fake.addSession({ client_reference_id: 'user-123' }).id, EMAIL)
    await POST()
    expect(portalCalls()).toMatchObject([{ customer: rowCustomer }])
  })

  it("never opens another person's portal, even for the same email", async () => {
    fake.pay(fake.addSession({ client_reference_id: 'user-456' }).id, EMAIL)
    await POST()
    expect(portalCalls()).toMatchObject([{ customer: rowCustomer }])
  })

  it.each(['checkout/sessions', 'subscriptions', 'billing_portal/sessions'])(
    'returns 503 when Stripe fails at %s',
    async (path) => {
      fake.before = (call) => {
        if (call.path === path) {
          throw new FakeApiError(500, { type: 'api_error', message: 'Stripe is down' })
        }
      }
      const res = await POST()
      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({ error: 'Service unavailable, try again' })
      expect(mockReportError).toHaveBeenCalledTimes(1)
    },
  )

  it('returns 400 when the customer no longer exists at Stripe', async () => {
    fake.customers.get(rowCustomer)!.deleted = true
    const res = await POST()
    expect(res.status).toBe(400)
    expect(await res.json()).toEqual({ error: 'No subscription found' })
    expect(mockReportError).not.toHaveBeenCalled()
  })

  it('returns 401 when unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const res = await POST()
    expect(res.status).toBe(401)
    expect(mockLimit).not.toHaveBeenCalled()
  })

  it('returns 400 when user has no Stripe customer id', async () => {
    rowHolds(null)
    const res = await POST()
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body).toMatchObject({ error: 'No subscription found' })
  })

  it('returns 400 when user record not found', async () => {
    mockLoadPerson.mockResolvedValue(null)
    const res = await POST()
    expect(res.status).toBe(400)
  })
})
