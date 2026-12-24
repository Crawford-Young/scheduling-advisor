import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockReturningUpsert = vi.hoisted(() =>
  vi.fn().mockResolvedValue([
    {
      id: 'ps-1',
      endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
      p256dh: 'p256',
      auth: 'auth',
    },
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

// The batch: a lock on the person's row, the save, the eviction. Each settles as
// neon-http's does; which rows the eviction takes is the SQL's
// (tests/integration/push-subscriptions.pg.test.ts).
const mockBatch = vi.hoisted(() => vi.fn((statements: unknown[]) => Promise.all(statements)))
const mockOffset = vi.hoisted(() => vi.fn().mockReturnValue({}))
const mockFor = vi.hoisted(() => vi.fn().mockResolvedValue([{ id: 'user-123' }]))
// pushDeviceStatus' one read: which rows it joins is the SQL's (the same pg test).
const mockStatusRows = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() =>
  vi.fn().mockReturnValue({
    from: () => ({
      where: () => ({ for: mockFor, orderBy: () => ({ offset: mockOffset }) }),
      leftJoin: () => ({ leftJoin: () => ({ where: mockStatusRows }) }),
    }),
  }),
)
const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))

vi.mock('@/db', () => ({
  db: { insert: mockInsert, delete: mockDelete, select: mockSelect, batch: mockBatch },
}))
vi.mock('@/db/schema', () => ({ calendarPrefs: {}, pushSubscriptions: {}, users: {} }))
vi.mock('@/lib/logger', () => ({ logger }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))

import { checkRateLimit } from '@/lib/rate-limit-guard'
import { MAX_PUSH_DEVICES } from '@/lib/schemas/push-subscription'
import { UNSUPPORTED_PUSH_SERVICE } from '@/lib/push-endpoint'
import {
  pushDeviceStatus,
  subscribeToPush,
  unsubscribeFromPush,
} from '@/server/actions/push-subscriptions'

const validSub = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
  p256dh: 'p256dh-key',
  auth: 'auth-key',
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
  mockStatusRows.mockResolvedValue([{ deviceId: 'ps-1', remindersEnabled: true }])
})

describe('subscribeToPush', () => {
  it('upserts subscription with valid input', async () => {
    const result = await subscribeToPush(validSub)
    expect(result).toMatchObject({ data: { endpoint: 'https://fcm.googleapis.com/fcm/send/abc' } })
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

  it.each([
    ['another host', 'https://push.example.com/send/secret-path?token=secret'],
    ['a lookalike host', 'https://push.apple.com.evil.test/secret-path'],
    ['another port', 'https://fcm.googleapis.com:8443/secret-path'],
    ['credentials', 'https://secret:secret@fcm.googleapis.com/secret-path'],
  ])('refuses %s as an unsupported push service, saving nothing', async (_name, endpoint) => {
    expect(await subscribeToPush({ ...validSub, endpoint })).toEqual({
      error: UNSUPPORTED_PUSH_SERVICE,
    })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockBatch).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledWith(
      { userId: 'user-123', pushHost: new URL(endpoint).hostname },
      expect.any(String),
    )
    expect(
      JSON.stringify([logger.info, logger.warn, logger.error].map((l) => l.mock.calls)),
    ).not.toContain('secret')
  })

  it('saves and evicts in one batch, behind a lock on the person', async () => {
    await subscribeToPush(validSub)

    expect(mockBatch).toHaveBeenCalledTimes(1)
    expect(mockBatch.mock.calls[0]![0]).toHaveLength(3)
    const [locked] = mockFor.mock.invocationCallOrder
    const [saved] = mockInsert.mock.invocationCallOrder
    const [evicted] = mockDelete.mock.invocationCallOrder
    expect(locked).toBeLessThan(saved!)
    expect(saved).toBeLessThan(evicted!)
  })

  it('keeps the saved device and the nine newest others', async () => {
    await subscribeToPush(validSub)

    expect(MAX_PUSH_DEVICES).toBe(10)
    expect(mockOffset).toHaveBeenCalledWith(9)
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
    const result = await unsubscribeFromPush('https://fcm.googleapis.com/fcm/send/abc')
    expect(result).toMatchObject({ data: { success: true } })
    expect(mockDelete).toHaveBeenCalled()
  })

  it('deletes a stored endpoint whose host is not a supported push service', async () => {
    const result = await unsubscribeFromPush('https://push.example.com/old')
    expect(result).toEqual({ data: { success: true } })
    expect(mockDelete).toHaveBeenCalledTimes(1)
  })

  it('returns error when unauthenticated', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const result = await unsubscribeFromPush('https://fcm.googleapis.com/fcm/send/abc')
    expect(result).toMatchObject({ error: 'Unauthorized' })
  })
})

describe('pushDeviceStatus', () => {
  it.each([
    ['a saved device, reminders on', { deviceId: 'ps-1', remindersEnabled: true }, true, true],
    ['a saved device, reminders off', { deviceId: 'ps-1', remindersEnabled: false }, true, false],
    ['no saved row, reminders on', { deviceId: null, remindersEnabled: true }, false, true],
    ['neither row', { deviceId: null, remindersEnabled: null }, false, false],
  ])('answers %s with two flags and nothing else', async (_name, row, saved, remindersEnabled) => {
    mockStatusRows.mockResolvedValue([row])
    expect(await pushDeviceStatus(validSub.endpoint)).toEqual({ data: { saved, remindersEnabled } })
  })

  it('answers not saved for an account with no row', async () => {
    mockStatusRows.mockResolvedValue([])
    expect(await pushDeviceStatus(validSub.endpoint)).toEqual({
      data: { saved: false, remindersEnabled: false },
    })
  })

  it.each([
    ['a malformed endpoint', 'not-a-url'],
    ['something that is not a string', { endpoint: validSub.endpoint }],
  ])('refuses %s without a query', async (_name, input) => {
    const result = await pushDeviceStatus(input)
    expect(result).toHaveProperty('error')
    expect(result).not.toEqual({ error: 'Too many requests' })
    expect(mockSelect).not.toHaveBeenCalled()
  })
})

const ENDPOINT = 'https://fcm.googleapis.com/fcm/send/abc'

describe.each([
  ['subscribeToPush', () => subscribeToPush(validSub)],
  ['unsubscribeFromPush', () => unsubscribeFromPush(ENDPOINT)],
  ['pushDeviceStatus', () => pushDeviceStatus(ENDPOINT)],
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
    expect(mockSelect).not.toHaveBeenCalled()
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

  it('pushDeviceStatus answers Too many requests to a limited caller with bad input', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue('limited')
    expect(await pushDeviceStatus('not-a-url')).toEqual({ error: 'Too many requests' })
  })
})
