import { beforeEach, describe, expect, it, vi } from 'vitest'

// The userId-parameter core (cybond-specs#37): identity is the caller's
// argument, never a session read, and every statement is scoped to it. The
// full save behaviour is pinned through the action wrapper in
// src/server/actions/day-reflection.test.ts; these cases pin the core's own
// contract.

const mockEventWhere = vi.hoisted(() => vi.fn())
const mockCheckInWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

const mockReturning = vi.hoisted(() => vi.fn())
const mockOnConflict = vi.hoisted(() => vi.fn().mockReturnValue({ returning: mockReturning }))
const mockValues = vi.hoisted(() => vi.fn().mockReturnValue({ onConflictDoUpdate: mockOnConflict }))
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockValues }))

const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))

const mockAuth = vi.hoisted(() => vi.fn())
const mockCheckRateLimit = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({
  db: { select: mockSelect, insert: mockInsert, update: mockUpdate },
}))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    startAt: 'events.startAt',
  },
  checkIns: {
    id: 'checkIns.id',
    userId: 'checkIns.userId',
    eventId: 'checkIns.eventId',
    routeId: 'checkIns.routeId',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  inArray: vi.fn((col: unknown, val: unknown) => ({ op: 'inArray', col, val })),
  isNull: vi.fn((col: unknown) => ({ op: 'isNull', col })),
  isNotNull: vi.fn((col: unknown) => ({ op: 'isNotNull', col })),
  sql: { raw: vi.fn((text: string) => ({ op: 'raw', text })) },
}))

import { revalidatePath } from 'next/cache'
import { checkIns, events } from '@/db/schema'
import { logger } from '@/lib/logger'
import { SESSION_CHECK_IN_ERROR } from '@/lib/day-check-in'
import { saveDayCheckInFor } from '@/server/core/check-ins'

const USER_B = 'user-b'
const EVENT_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const START = new Date('2026-12-07T14:00:00Z')
const INPUT = { entries: [{ eventId: EVENT_ID, answer: 'did' }] }

beforeEach(() => {
  vi.clearAllMocks()
  mockFrom.mockImplementation((table: unknown) =>
    table === events ? { where: mockEventWhere } : { where: mockCheckInWhere },
  )
  mockEventWhere.mockResolvedValue([{ id: EVENT_ID, seriesId: null, startAt: START }])
  mockCheckInWhere.mockResolvedValue([])
  mockReturning.mockResolvedValue([{ id: 'c1' }])
  mockUpdateWhere.mockResolvedValue(undefined)
})

describe('saveDayCheckInFor', () => {
  it('takes identity from its argument: no session read, no limiter', async () => {
    expect(await saveDayCheckInFor(USER_B, INPUT)).toHaveProperty('data')
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
  })

  it('binds every read and write to the given user', async () => {
    await saveDayCheckInFor(USER_B, INPUT)
    expect(mockEventWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.userId', val: USER_B },
        { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
      ],
    })
    expect(mockCheckInWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'checkIns.userId', val: USER_B },
        { op: 'inArray', col: 'checkIns.eventId', val: [EVENT_ID] },
        { op: 'isNotNull', col: 'checkIns.routeId' },
      ],
    })
    expect(mockInsert).toHaveBeenCalledWith(checkIns)
    expect(mockValues).toHaveBeenCalledWith([
      expect.objectContaining({ userId: USER_B, eventId: EVENT_ID, routeId: null }),
    ])
    const conflict = mockOnConflict.mock.calls[0]![0] as { setWhere: unknown }
    expect(conflict.setWhere).toEqual({
      op: 'and',
      args: [
        { op: 'eq', col: 'checkIns.userId', val: USER_B },
        { op: 'isNull', col: 'checkIns.routeId' },
      ],
    })
    expect(mockUpdateWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: 'events.userId', val: USER_B },
        { op: 'inArray', col: 'events.id', val: [EVENT_ID] },
      ],
    })
  })

  it('answers Event not found for another user’s event id, and writes nothing', async () => {
    // The read is bound to the caller, so someone else's event is no row at all.
    mockEventWhere.mockResolvedValue([])
    expect(await saveDayCheckInFor(USER_B, INPUT)).toEqual({ error: 'Event not found' })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('runs the strict parse itself: a userId in the input is refused before any read', async () => {
    const result = await saveDayCheckInFor(USER_B, { ...INPUT, userId: 'user-a' })
    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('never overwrites a session check-in', async () => {
    mockCheckInWhere.mockResolvedValue([{ eventId: EVENT_ID }])
    expect(await saveDayCheckInFor(USER_B, INPUT)).toEqual({ error: SESSION_CHECK_IN_ERROR })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('revalidates the pages that show check-ins after a save', async () => {
    await saveDayCheckInFor(USER_B, INPUT)
    expect(revalidatePath).toHaveBeenCalledWith('/reflections')
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('logs only the class name of a failure: a driver error carries the note it was writing', async () => {
    const failure = Object.assign(new Error('Failed query: insert ... params: a private note'), {
      name: 'DrizzleQueryError',
      params: [USER_B, EVENT_ID, 'a private note'],
    })
    mockReturning.mockRejectedValue(failure)

    expect(await saveDayCheckInFor(USER_B, INPUT)).toEqual({ error: 'Failed to save check-in' })

    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, errorName: 'DrizzleQueryError' },
      'saveDayCheckIn failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('private note')
  })

  it('logs a thrown value that is no Error as unknown', async () => {
    mockReturning.mockRejectedValue('a private note')

    await saveDayCheckInFor(USER_B, INPUT)

    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, errorName: 'unknown' },
      'saveDayCheckIn failed',
    )
  })
})
