import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockEventWhere = vi.hoisted(() => vi.fn())
const mockCheckInWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

const mockReturning = vi.hoisted(() => vi.fn())
const mockOnConflict = vi.hoisted(() => vi.fn().mockReturnValue({ returning: mockReturning }))
const mockValues = vi.hoisted(() =>
  vi.fn().mockReturnValue({ onConflictDoUpdate: mockOnConflict, returning: mockReturning }),
)
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockValues }))

const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))

/** One transaction on neon-http: every statement's rows, in order. */
const mockBatch = vi.hoisted(() => vi.fn(async (queries: unknown[]) => Promise.all(queries)))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/queries/tokens', () => ({ getTokenBalance: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn() }))
vi.mock('@/server/check-in-entry-days', () => ({
  readCheckInTimes: vi.fn(),
  restampCheckInEntries: vi.fn(),
}))
// Their SQL is pinned in src/server/check-in-writes.test.ts: here each stands for itself.
vi.mock('@/server/check-in-writes', () => ({
  lockSeriesOfEvents: (userId: string, eventIds: readonly string[]) => ({
    op: 'lockSeriesOfEvents',
    userId,
    eventIds,
  }),
  lockEvents: (userId: string, eventIds: readonly string[], strength: string) => ({
    op: 'lockEvents',
    userId,
    eventIds,
    strength,
  }),
  currentSeriesId: (userId: string, eventId: string) => ({
    op: 'currentSeriesId',
    userId,
    eventId,
  }),
}))
vi.mock('@/db', () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate, batch: mockBatch },
}))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    startAt: 'events.startAt',
    status: 'events.status',
    updatedAt: 'events.updatedAt',
  },
  checkIns: {
    id: 'checkIns.id',
    userId: 'checkIns.userId',
    eventId: 'checkIns.eventId',
    routeId: 'checkIns.routeId',
  },
  conversations: { id: 'conversations.id' },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  inArray: vi.fn((col: unknown, val: unknown) => ({ op: 'inArray', col, val })),
  isNull: vi.fn((col: unknown) => ({ op: 'isNull', col })),
  isNotNull: vi.fn((col: unknown) => ({ op: 'isNotNull', col })),
  sql: Object.assign(
    vi.fn(() => ({ op: 'sql' })),
    { raw: vi.fn((text: string) => ({ op: 'raw', text })) },
  ),
}))

import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { getTokenBalance } from '@/server/queries/tokens'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { readCheckInTimes, restampCheckInEntries } from '@/server/check-in-entry-days'
import { checkIns, conversations, events } from '@/db/schema'
import { and, eq, inArray, isNotNull, isNull } from 'drizzle-orm'
import { UNAVAILABLE_MESSAGE } from '@/lib/rate-limit-guard'
import { NO_TOKENS_ERROR, SESSION_CHECK_IN_ERROR, WHOLE_EVENT_ITEM_ID } from '@/lib/day-check-in'
import { DAY_CHECK_IN_GONE_ERROR } from '@/server/core/check-ins'
import { saveDayCheckInChanges, startReflectionChat } from './day-reflection'

const USER_ID = 'user-1'
const EVENT_A = '1c9e2b7a-3d4f-4a5b-8c6d-7e8f9a0b1c2d'
const EVENT_B = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const SERIES_ID = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d'
const START_A = new Date('2026-12-07T14:00:00Z')
const START_B = new Date('2026-12-07T19:00:00Z')
const NOW = new Date('2026-12-08T03:00:00Z')
const BEFORE = [{ id: 'c1', occurredAt: new Date('2026-12-06T14:00:00Z') }]
const DAY_MS = 24 * 60 * 60 * 1000
const CONVERSATION_TTL_DAYS = 30

const INPUT = {
  entries: [
    { eventId: EVENT_A, answer: 'did', note: ' felt strong ' },
    { eventId: EVENT_B, answer: 'didnt' },
  ],
}

function signIn(id: string | null = USER_ID): void {
  vi.mocked(auth).mockResolvedValue((id === null ? null : { user: { id } }) as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  signIn()
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  mockFrom.mockImplementation((table: unknown) =>
    table === events ? { where: mockEventWhere } : { where: mockCheckInWhere },
  )
  mockEventWhere.mockResolvedValue([
    { id: EVENT_A, seriesId: SERIES_ID, startAt: START_A },
    { id: EVENT_B, seriesId: null, startAt: START_B },
  ])
  mockCheckInWhere.mockResolvedValue([])
  mockReturning.mockResolvedValue([{ id: 'c1' }, { id: 'c2' }])
  mockUpdateWhere.mockResolvedValue(undefined)
  vi.mocked(getTokenBalance).mockResolvedValue(5)
  vi.mocked(getViewerTimeZone).mockResolvedValue('America/New_York')
  vi.mocked(readCheckInTimes).mockResolvedValue(BEFORE)
})

afterEach(() => {
  vi.useRealTimers()
})

describe('saveDayCheckInChanges', () => {
  it('refuses a signed-out caller before any read', async () => {
    signIn(null)
    expect(await saveDayCheckInChanges(INPUT)).toEqual({ error: 'Unauthorized' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('refuses when rate limited, and fails open when the limiter is down', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await saveDayCheckInChanges(INPUT)).toEqual({ error: 'Too many requests' })
    expect(mockSelect).not.toHaveBeenCalled()

    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('down'))
    expect(await saveDayCheckInChanges(INPUT)).toHaveProperty('data')
  })

  it('rejects a smuggled userId before any read', async () => {
    const result = await saveDayCheckInChanges({ ...INPUT, userId: 'someone-else' })
    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('loads the events by id AND the session user', async () => {
    await saveDayCheckInChanges(INPUT)
    expect(mockEventWhere).toHaveBeenCalledWith(
      and(eq(events.userId, USER_ID), inArray(events.id, [EVENT_A, EVENT_B])),
    )
  })

  it('refuses when any event is not the session user’s', async () => {
    mockEventWhere.mockResolvedValue([{ id: EVENT_A, seriesId: SERIES_ID, startAt: START_A }])
    expect(await saveDayCheckInChanges(INPUT)).toEqual({ error: 'Event not found' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('refuses an event with no time', async () => {
    mockEventWhere.mockResolvedValue([
      { id: EVENT_A, seriesId: SERIES_ID, startAt: START_A },
      { id: EVENT_B, seriesId: null, startAt: null },
    ])
    expect(await saveDayCheckInChanges(INPUT)).toEqual({ error: 'This event has no time' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('never overwrites a detailed session check-in', async () => {
    mockCheckInWhere.mockResolvedValue([{ eventId: EVENT_B }])
    expect(await saveDayCheckInChanges(INPUT)).toEqual({ error: SESSION_CHECK_IN_ERROR })
    expect(mockCheckInWhere).toHaveBeenCalledWith(
      and(
        eq(checkIns.userId, USER_ID),
        inArray(checkIns.eventId, [EVENT_A, EVENT_B]),
        isNotNull(checkIns.routeId),
      ),
    )
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('upserts one route-less whole-event row per entry, guarded to the user’s own day rows', async () => {
    expect(await saveDayCheckInChanges(INPUT)).toEqual({ data: { savedAt: NOW.toISOString() } })
    expect(mockInsert).toHaveBeenCalledWith(checkIns)
    expect(mockValues).toHaveBeenCalledWith([
      {
        userId: USER_ID,
        eventId: EVENT_A,
        seriesId: { op: 'currentSeriesId', userId: USER_ID, eventId: EVENT_A },
        routeId: null,
        occurredAt: START_A,
        results: [{ itemId: WHOLE_EVENT_ITEM_ID, status: 'done', note: 'felt strong' }],
        createdAt: NOW,
        updatedAt: NOW,
      },
      {
        userId: USER_ID,
        eventId: EVENT_B,
        seriesId: { op: 'currentSeriesId', userId: USER_ID, eventId: EVENT_B },
        routeId: null,
        occurredAt: START_B,
        results: [{ itemId: WHOLE_EVENT_ITEM_ID, status: 'skipped' }],
        createdAt: NOW,
        updatedAt: NOW,
      },
    ])
    const conflict = mockOnConflict.mock.calls[0]![0] as {
      target: unknown
      set: Record<string, unknown>
      setWhere: unknown
    }
    expect(conflict.target).toBe(checkIns.eventId)
    expect(Object.keys(conflict.set).sort()).toEqual(
      ['occurredAt', 'results', 'seriesId', 'updatedAt'].sort(),
    )
    expect(conflict.set.seriesId).toEqual({ op: 'raw', text: 'excluded.series_id' })
    expect(conflict.setWhere).toEqual(and(eq(checkIns.userId, USER_ID), isNull(checkIns.routeId)))
  })

  it('marks did events completed and didn’t events pending, scoped to the user', async () => {
    await saveDayCheckInChanges(INPUT)
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'completed', updatedAt: NOW })
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'pending', updatedAt: NOW })
    expect(mockUpdateWhere).toHaveBeenCalledWith(
      and(eq(events.userId, USER_ID), inArray(events.id, [EVENT_A])),
    )
    expect(mockUpdateWhere).toHaveBeenCalledWith(
      and(eq(events.userId, USER_ID), inArray(events.id, [EVENT_B])),
    )
    expect(revalidatePath).not.toHaveBeenCalledWith('/reflections')
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('writes a note into the stored answer, and nothing on the event', async () => {
    mockUpdateWhere.mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'c1' }]) })
    // No session check-in, then both events hold an answer.
    mockCheckInWhere
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ eventId: EVENT_A }, { eventId: EVENT_B }])
    const entries = [
      { eventId: EVENT_A, note: 'soup' },
      { eventId: EVENT_B, note: '' },
    ]
    expect(await saveDayCheckInChanges({ entries })).toHaveProperty('data')
    expect(mockUpdate.mock.calls).toEqual([[checkIns], [checkIns]])
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('refuses a note whose answer is gone, and an entry naming nothing', async () => {
    mockUpdateWhere.mockReturnValue({ returning: vi.fn().mockResolvedValue([]) })
    expect(await saveDayCheckInChanges({ entries: [{ eventId: EVENT_A, note: 'x' }] })).toEqual({
      error: DAY_CHECK_IN_GONE_ERROR,
    })
    expect(await saveDayCheckInChanges({ entries: [{ eventId: EVENT_A }] })).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('skips the status update nobody needs', async () => {
    mockEventWhere.mockResolvedValue([{ id: EVENT_A, seriesId: null, startAt: START_A }])
    mockReturning.mockResolvedValue([{ id: 'c1' }])
    await saveDayCheckInChanges({ entries: [{ eventId: EVENT_A, answer: 'did' }] })
    expect(mockUpdateSet).toHaveBeenCalledTimes(1)
    expect(mockUpdateSet).toHaveBeenCalledWith({ status: 'completed', updatedAt: NOW })
  })

  it('reads the check-ins’ old times before the save, then moves the values on them (#249)', async () => {
    expect(await saveDayCheckInChanges(INPUT)).toHaveProperty('data')
    expect(readCheckInTimes).toHaveBeenCalledWith(USER_ID, [EVENT_A, EVENT_B])
    expect(vi.mocked(readCheckInTimes).mock.invocationCallOrder[0]).toBeLessThan(
      mockInsert.mock.invocationCallOrder[0]!,
    )
    expect(restampCheckInEntries).toHaveBeenCalledWith(USER_ID, BEFORE)
  })

  it('reads no times for input that does not parse, so nothing can move', async () => {
    vi.mocked(readCheckInTimes).mockResolvedValueOnce([])
    expect(await saveDayCheckInChanges({ entries: 'nope' })).toHaveProperty('error')
    expect(readCheckInTimes).toHaveBeenCalledWith(USER_ID, [])
    expect(restampCheckInEntries).toHaveBeenCalledWith(USER_ID, [])
  })

  it('fails when the upsert skipped a row (a session check-in landed meanwhile)', async () => {
    mockReturning.mockResolvedValue([{ id: 'c1' }])
    expect(await saveDayCheckInChanges(INPUT)).toEqual({ error: 'Failed to save check-in' })
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
    // The rows it did write took their new starts: their goal values still follow (#249).
    expect(restampCheckInEntries).toHaveBeenCalledWith(USER_ID, BEFORE)
  })

  it('logs a DB failure and returns an error, never a throw', async () => {
    mockEventWhere.mockRejectedValue(new Error('boom'))
    expect(await saveDayCheckInChanges(INPUT)).toEqual({ error: 'Failed to save check-in' })
    expect(logger.error).toHaveBeenCalled()
  })
})

describe('startReflectionChat', () => {
  it('refuses a signed-out caller', async () => {
    signIn(null)
    expect(await startReflectionChat()).toEqual({ error: 'Unauthorized' })
    expect(getTokenBalance).not.toHaveBeenCalled()
  })

  it('refuses without a token, before the limiter', async () => {
    vi.mocked(getTokenBalance).mockResolvedValue(0)
    expect(await startReflectionChat()).toEqual({ error: NO_TOKENS_ERROR })
    expect(getTokenBalance).toHaveBeenCalledWith(USER_ID)
    expect(ratelimit.limit).not.toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('fails closed when the balance cannot be read', async () => {
    vi.mocked(getTokenBalance).mockRejectedValue(new Error('db down'))
    expect(await startReflectionChat()).toEqual({ error: 'Could not check your tokens' })
    expect(logger.error).toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('fails closed when the limiter is down, and refuses when limited', async () => {
    vi.mocked(ratelimit.limit).mockRejectedValueOnce(new Error('down'))
    expect(await startReflectionChat()).toEqual({ error: UNAVAILABLE_MESSAGE })
    vi.mocked(ratelimit.limit).mockResolvedValueOnce({ success: false } as never)
    expect(await startReflectionChat()).toEqual({ error: 'Too many requests' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('creates the user’s check-in conversation titled with their own date', async () => {
    mockReturning.mockResolvedValue([{ id: 'conv-1' }])
    expect(await startReflectionChat()).toEqual({ data: { id: 'conv-1' } })
    expect(mockInsert).toHaveBeenCalledWith(conversations)
    expect(mockValues).toHaveBeenCalledWith({
      userId: USER_ID,
      type: 'check_in',
      title: 'December 7, 2026 daily check-in',
      expiresAt: new Date(NOW.getTime() + CONVERSATION_TTL_DAYS * DAY_MS),
    })
  })

  it('returns an error when the insert fails or returns nothing', async () => {
    mockReturning.mockResolvedValueOnce([])
    expect(await startReflectionChat()).toEqual({ error: 'Failed to start the chat' })
    mockReturning.mockRejectedValueOnce(new Error('boom'))
    expect(await startReflectionChat()).toEqual({ error: 'Failed to start the chat' })
    expect(logger.error).toHaveBeenCalled()
  })
})

describe('module boundary', () => {
  it('is a use-server module that exports only async functions', async () => {
    const source = readFileSync(join(__dirname, 'day-reflection.ts'), 'utf8')
    expect(source.startsWith("'use server'")).toBe(true)
    const mod = await import('./day-reflection')
    for (const value of Object.values(mod)) {
      expect(value).toBeTypeOf('function')
      expect((value as () => unknown).constructor.name).toBe('AsyncFunction')
    }
  })
})
