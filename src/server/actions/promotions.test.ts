import { beforeEach, describe, expect, it, vi } from 'vitest'

// cybond-specs#21: redeeming a promotion code on the Tokens page. Threat model:
// a client-callable POST endpoint that creates money-valued credit. Identity
// from auth() only; a dedicated stricter limiter, keyed on the session user,
// fails CLOSED and runs before any parsing or DB read; one message covers both
// an unknown and an unavailable code, so the endpoint is no code oracle.

const { mockRedeem, mockLimit } = vi.hoisted(() => ({
  mockRedeem: vi.fn(),
  mockLimit: vi.fn(),
}))

vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }) }))
vi.mock('@/lib/redis', () => ({
  ratelimit: { limit: vi.fn() },
  redeemRatelimit: { limit: mockLimit },
}))
vi.mock('@/server/promotions', () => ({ redeemPromotionCode: mockRedeem }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { auth } from '@/auth'
import { revalidatePath } from 'next/cache'
import { ratelimit } from '@/lib/redis'
import { redeemPromotion } from '@/server/actions/promotions'

const NOT_VALID = { error: 'That code is not valid' }

beforeEach(() => {
  vi.clearAllMocks()
  mockLimit.mockResolvedValue({ success: true })
  mockRedeem.mockResolvedValue('granted')
})

describe('module export shape', () => {
  it('every export is a function (use server contract)', async () => {
    const mod = await import('@/server/actions/promotions')
    for (const [name, value] of Object.entries(mod)) {
      expect(typeof value, `export "${name}" must be a function`).toBe('function')
    }
  })
})

describe('redeemPromotion', () => {
  it('refuses without a session, before the limiter or any lookup', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await redeemPromotion({ code: 'LAUNCH' })).toEqual({ error: 'Unauthorized' })
    expect(mockLimit).not.toHaveBeenCalled()
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('limits on the dedicated limiter, keyed on the session user, never the shared one', async () => {
    await redeemPromotion({ code: 'LAUNCH' })
    expect(mockLimit).toHaveBeenCalledWith('promo-redeem:user-123')
    expect(ratelimit.limit).not.toHaveBeenCalled()
  })

  it('refuses over the limit before parsing the input', async () => {
    mockLimit.mockResolvedValueOnce({ success: false })
    expect(await redeemPromotion('not an object')).toEqual({ error: 'Too many requests' })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('fails closed while the limiter is down', async () => {
    mockLimit.mockRejectedValueOnce(new Error('upstash down'))
    expect(await redeemPromotion({ code: 'LAUNCH' })).toEqual({
      error: 'Service unavailable, try again',
    })
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it.each([
    ['a non-object', 'LAUNCH'],
    ['a missing code', {}],
    ['a blank code', { code: '   ' }],
    ['an over-long code', { code: 'x'.repeat(65) }],
    ['an unknown key', { code: 'LAUNCH', userId: 'someone-else' }],
  ])('answers %s with the uniform not-valid message and no lookup', async (_name, input) => {
    expect(await redeemPromotion(input)).toEqual(NOT_VALID)
    expect(mockRedeem).not.toHaveBeenCalled()
  })

  it('redeems the trimmed code for the session user and refreshes /tokens', async () => {
    expect(await redeemPromotion({ code: '  LAUNCH  ' })).toEqual({ data: { redeemed: true } })
    expect(mockRedeem).toHaveBeenCalledWith('user-123', 'LAUNCH')
    expect(revalidatePath).toHaveBeenCalledWith('/tokens')
  })

  it('accepts a 64-character code', async () => {
    const code = 'x'.repeat(64)
    await redeemPromotion({ code })
    expect(mockRedeem).toHaveBeenCalledWith('user-123', code)
  })

  it('gives an unknown and an unavailable code the same message', async () => {
    mockRedeem.mockResolvedValueOnce('not_available')
    expect(await redeemPromotion({ code: 'ENDED' })).toEqual(NOT_VALID)
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('says a code was already redeemed', async () => {
    mockRedeem.mockResolvedValueOnce('already_granted')
    expect(await redeemPromotion({ code: 'LAUNCH' })).toEqual({
      error: 'You already redeemed this code',
    })
  })

  it('asks for a retry when the grant failed', async () => {
    mockRedeem.mockResolvedValueOnce('failed')
    expect(await redeemPromotion({ code: 'LAUNCH' })).toEqual({
      error: 'Could not redeem the code, try again',
    })
  })
})
