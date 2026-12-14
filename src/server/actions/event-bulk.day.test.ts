import { describe, it, expect, vi, beforeEach } from 'vitest'

// "Every <Weekday>" (cybond-specs#46): the action is a thin wrapper over the
// userId-parameter core. Identity comes only from the session, the shared
// limiter runs before the core, and the core gets the payload as sent.

const mockAuth = vi.hoisted(() => vi.fn())
const mockCheckRateLimit = vi.hoisted(() => vi.fn())
const mockUpdateSeriesDayFor = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
vi.mock('@/server/core/series-edit', () => ({
  updateSeriesDayFor: mockUpdateSeriesDayFor,
  updateSeriesOccurrencesFor: vi.fn(),
}))
vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { updateSeriesDay } from '@/server/actions/event-bulk'

const INPUT = { eventId: '550e8400-e29b-41d4-a716-446655440000', title: 'Legs' }

beforeEach(() => {
  vi.clearAllMocks()
  mockAuth.mockResolvedValue({ user: { id: 'user-123' } })
  mockCheckRateLimit.mockResolvedValue('ok')
  mockUpdateSeriesDayFor.mockResolvedValue({ data: { weekday: 1 } })
})

describe('updateSeriesDay', () => {
  it('hands the session user and the payload as sent to the core, and answers its result', async () => {
    expect(await updateSeriesDay(INPUT)).toEqual({ data: { weekday: 1 } })
    expect(mockCheckRateLimit).toHaveBeenCalledWith('user-123')
    expect(mockUpdateSeriesDayFor).toHaveBeenCalledWith('user-123', INPUT)
  })

  it('a userId in the payload is not an identity: the core gets the session user', async () => {
    await updateSeriesDay({ ...INPUT, userId: 'user-b' })

    expect(mockUpdateSeriesDayFor).toHaveBeenCalledWith('user-123', { ...INPUT, userId: 'user-b' })
  })

  it('returns Unauthorized without a session and never reaches the core', async () => {
    mockAuth.mockResolvedValue(null)

    expect(await updateSeriesDay(INPUT)).toEqual({ error: 'Unauthorized' })
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
    expect(mockUpdateSeriesDayFor).not.toHaveBeenCalled()
  })

  it('returns Too many requests when rate limited, and never reaches the core', async () => {
    mockCheckRateLimit.mockResolvedValue('limited')

    expect(await updateSeriesDay(INPUT)).toEqual({ error: 'Too many requests' })
    expect(mockUpdateSeriesDayFor).not.toHaveBeenCalled()
  })
})
