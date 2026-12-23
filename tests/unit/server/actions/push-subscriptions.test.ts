import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockReturningUpsert = vi.hoisted(() =>
  vi
    .fn()
    .mockResolvedValue([
      { id: 'ps-1', endpoint: 'https://fcm.example.com/abc', p256dh: 'p256', auth: 'auth' },
    ]),
)
const mockOnConflictDoUpdate = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockReturningUpsert }),
)
const mockValuesInsert = vi.hoisted(() =>
  vi.fn().mockReturnValue({ onConflictDoUpdate: mockOnConflictDoUpdate }),
)
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockValuesInsert }))

const mockWhereDelete = vi.hoisted(() => vi.fn().mockResolvedValue([]))
const mockDelete = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhereDelete }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
  stillSignedIn: vi.fn(),
}))

vi.mock('@/db', () => ({ db: { insert: mockInsert, delete: mockDelete } }))
vi.mock('@/db/schema', () => ({ pushSubscriptions: {} }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))

import { stillSignedIn } from '@/auth'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { subscribeToPush, unsubscribeFromPush } from '@/server/actions/push-subscriptions'

const validSub = {
  endpoint: 'https://fcm.example.com/abc',
  p256dh: 'p256dh-key',
  auth: 'auth-key',
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
  vi.mocked(stillSignedIn).mockResolvedValue(true)
})

describe('subscribeToPush', () => {
  it('upserts subscription with valid input', async () => {
    const result = await subscribeToPush(validSub)
    expect(result).toMatchObject({ data: { endpoint: 'https://fcm.example.com/abc' } })
  })

  it('moves a re-registered endpoint to the session user (a shared device)', async () => {
    await subscribeToPush(validSub)

    expect(mockValuesInsert).toHaveBeenCalledWith({ userId: 'user-123', ...validSub })
    expect(mockOnConflictDoUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        set: { userId: 'user-123', p256dh: 'p256dh-key', auth: 'auth-key' },
      }),
    )
  })

  it('keeps no device that was signed out meanwhile', async () => {
    vi.mocked(stillSignedIn).mockResolvedValue(false)
    await expect(subscribeToPush(validSub)).resolves.toEqual({ error: 'Unauthorized' })
    expect(vi.mocked(stillSignedIn).mock.invocationCallOrder[0]!).toBeGreaterThan(
      mockReturningUpsert.mock.invocationCallOrder[0]!,
    )
    expect(mockWhereDelete).toHaveBeenCalledOnce()
  })

  it('returns error for invalid endpoint', async () => {
    const result = await subscribeToPush({ ...validSub, endpoint: 'not-a-url' })
    expect(result).toHaveProperty('error')
  })

  it('returns error when unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const result = await subscribeToPush(validSub)
    expect(result).toMatchObject({ error: 'Unauthorized' })
  })

  it('returns error when p256dh missing', async () => {
    const result = await subscribeToPush({ endpoint: validSub.endpoint, auth: 'auth-key' })
    expect(result).toHaveProperty('error')
  })
})

describe('unsubscribeFromPush', () => {
  it('returns the invalid-input error for a malformed endpoint, without deleting', async () => {
    const result = await unsubscribeFromPush('not-a-url')
    expect(result).toHaveProperty('error')
    expect(result).not.toEqual({ error: 'Too many requests' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('deletes subscription by endpoint', async () => {
    const result = await unsubscribeFromPush('https://fcm.example.com/abc')
    expect(result).toMatchObject({ data: { success: true } })
    expect(mockDelete).toHaveBeenCalled()
  })

  it('returns error when unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const result = await unsubscribeFromPush('https://fcm.example.com/abc')
    expect(result).toMatchObject({ error: 'Unauthorized' })
  })
})

const ENDPOINT = 'https://fcm.example.com/abc'

describe.each([
  ['subscribeToPush', () => subscribeToPush(validSub)],
  ['unsubscribeFromPush', () => unsubscribeFromPush(ENDPOINT)],
])('%s rate limiting', (_name, call) => {
  it('refuses a signed-out caller before the limiter or any query', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await call()).toEqual({ error: 'Unauthorized' })
    expect(checkRateLimit).not.toHaveBeenCalled()
  })

  it('keys the limiter on the session user', async () => {
    await call()
    expect(checkRateLimit).toHaveBeenCalledWith('user-123')
  })

  it('refuses over the limit without touching the table', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue('limited')
    expect(await call()).toEqual({ error: 'Too many requests' })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('refuses only a limited caller: an unreachable limiter still lets the call through', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue('unavailable')
    expect(await call()).toHaveProperty('data')
  })
})

describe('the limiter runs before the input is parsed', () => {
  it('subscribeToPush answers Too many requests to a limited caller with bad input', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue('limited')
    expect(await subscribeToPush({ endpoint: 'not-a-url' })).toEqual({ error: 'Too many requests' })
  })

  it('unsubscribeFromPush answers Too many requests to a limited caller with bad input', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue('limited')
    expect(await unsubscribeFromPush('not-a-url')).toEqual({ error: 'Too many requests' })
  })
})
