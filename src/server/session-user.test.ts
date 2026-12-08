import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockAuth = vi.hoisted(() => vi.fn())
const mockCheckRateLimit = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))

import { sessionUserId } from '@/server/session-user'

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: 'user-123' } })
  mockCheckRateLimit.mockResolvedValue('ok')
})

describe('sessionUserId', () => {
  it('returns the session user id once the shared limiter allows the call', async () => {
    expect(await sessionUserId()).toBe('user-123')
    expect(mockCheckRateLimit).toHaveBeenCalledWith('user-123')
  })

  it('answers Unauthorized with no session, before any limiter call', async () => {
    mockAuth.mockResolvedValueOnce(null)

    expect(await sessionUserId()).toEqual({ error: 'Unauthorized' })
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('answers Unauthorized for a session with no user id', async () => {
    mockAuth.mockResolvedValueOnce({ user: {} })

    expect(await sessionUserId()).toEqual({ error: 'Unauthorized' })
  })

  it('answers Too many requests when the limiter refuses', async () => {
    mockCheckRateLimit.mockResolvedValueOnce('limited')

    expect(await sessionUserId()).toEqual({ error: 'Too many requests' })
  })

  it('fails open when the limiter is unavailable (saving your own data never stops)', async () => {
    mockCheckRateLimit.mockResolvedValueOnce('unavailable')

    expect(await sessionUserId()).toBe('user-123')
  })
})
