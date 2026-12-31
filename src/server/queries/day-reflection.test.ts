import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockEventLimit = vi.hoisted(() => vi.fn())
const mockOrderBy = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockEventLimit }))
const mockCheckInWhere = vi.hoisted(() => vi.fn())
const mockRatingWhere = vi.hoisted(() => vi.fn())
const mockEventWhere = vi.hoisted(() => vi.fn().mockReturnValue({ orderBy: mockOrderBy }))
const mockFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

const mockUse24h = vi.hoisted(() => vi.fn())

vi.mock('@/server/core/read-rows', () => ({ readsOn24hClock: mockUse24h }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    title: 'events.title',
    startAt: 'events.startAt',
    allDay: 'events.allDay',
    tracked: 'events.tracked',
  },
  checkIns: {
    userId: 'checkIns.userId',
    eventId: 'checkIns.eventId',
    routeId: 'checkIns.routeId',
    results: 'checkIns.results',
  },
  dayRatings: {
    userId: 'dayRatings.userId',
    date: 'dayRatings.date',
    rating: 'dayRatings.rating',
    note: 'dayRatings.note',
  },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gte: vi.fn((col: unknown, val: unknown) => ({ op: 'gte', col, val })),
  lt: vi.fn((col: unknown, val: unknown) => ({ op: 'lt', col, val })),
  asc: vi.fn((col: unknown) => ({ op: 'asc', col })),
  inArray: vi.fn((col: unknown, val: unknown) => ({ op: 'inArray', col, val })),
}))

import { auth } from '@/auth'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { reportMessage } from '@/lib/report-error'
import { checkIns, dayRatings, events } from '@/db/schema'
import { and, asc, eq, gte, inArray, lt } from 'drizzle-orm'
import { MAX_DAY_EVENTS, buildReflectionPrompt, wholeEventResults } from '@/lib/day-check-in'
import { getDayReflection } from './day-reflection'

const USER_ID = 'user-1'
const EVENT_A = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const EVENT_B = '1c9e2b7a-3d4f-4a5b-8c6d-7e8f9a0b1c2d'
const EVENT_C = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d'
// 03:00 UTC on Dec 8 is still Monday Dec 7 in New York.
const NOW = new Date('2026-12-08T03:00:00Z')
const DAY_START = new Date('2026-12-07T05:00:00Z')
const DAY_END = new Date('2026-12-08T05:00:00Z')

const eventRows = [
  {
    id: EVENT_A,
    title: 'Gym',
    startAt: new Date('2026-12-07T14:00:00Z'),
    allDay: false,
    secret: 'x',
  },
  { id: EVENT_B, title: 'Deep work', startAt: new Date('2026-12-07T19:00:00Z'), allDay: false },
  { id: EVENT_C, title: 'Review', startAt: DAY_START, allDay: true },
]

function signIn(id: string | null = USER_ID): void {
  vi.mocked(auth).mockResolvedValue((id === null ? null : { user: { id } }) as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  signIn()
  mockUse24h.mockResolvedValue(false)
  vi.mocked(getViewerTimeZone).mockResolvedValue('America/New_York')
  mockFrom.mockImplementation((table: unknown) => {
    if (table === events) return { where: mockEventWhere }
    if (table === dayRatings) return { where: mockRatingWhere }
    return { where: mockCheckInWhere }
  })
  mockEventLimit.mockResolvedValue(eventRows)
  mockCheckInWhere.mockResolvedValue([])
  mockRatingWhere.mockResolvedValue([])
})

afterEach(() => {
  vi.useRealTimers()
})

describe('getDayReflection', () => {
  it('returns null when signed out, before any read', async () => {
    signIn(null)
    expect(await getDayReflection()).toBeNull()
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('uses the viewer it is handed, with no auth or zone lookup of its own', async () => {
    signIn(null)
    vi.mocked(getViewerTimeZone).mockResolvedValue('UTC')
    const reflection = await getDayReflection({
      userId: USER_ID,
      timeZone: 'America/New_York',
      use24h: false,
    })
    expect(reflection?.date).toBe('2026-12-07')
    expect(auth).not.toHaveBeenCalled()
    expect(getViewerTimeZone).not.toHaveBeenCalled()
    expect(mockUse24h).not.toHaveBeenCalled()
    expect(mockEventWhere).toHaveBeenCalledWith(
      and(
        eq(events.userId, USER_ID),
        eq(events.tracked, true),
        gte(events.startAt, DAY_START),
        lt(events.startAt, DAY_END),
      ),
    )
  })

  it('labels times on the session user’s own clock', async () => {
    mockUse24h.mockResolvedValue(true)
    const reflection = await getDayReflection()
    expect(mockUse24h).toHaveBeenCalledWith(USER_ID)
    expect(reflection?.events[1]?.timeLabel).toBe('14:00')
  })

  it('labels times on the clock the handed viewer names', async () => {
    const viewer = { userId: USER_ID, timeZone: 'America/New_York', use24h: true }
    const reflection = await getDayReflection(viewer)
    expect(reflection?.events[1]?.timeLabel).toBe('14:00')
  })

  it('reads only the session user’s tracked events starting in the viewer’s day, in order, capped', async () => {
    await getDayReflection()
    // #798: only a tracked event asks "did you do it?".
    expect(mockEventWhere).toHaveBeenCalledWith(
      and(
        eq(events.userId, USER_ID),
        eq(events.tracked, true),
        gte(events.startAt, DAY_START),
        lt(events.startAt, DAY_END),
      ),
    )
    expect(mockOrderBy).toHaveBeenCalledWith(asc(events.startAt), asc(events.id))
    expect(mockEventLimit).toHaveBeenCalledWith(MAX_DAY_EVENTS)
  })

  it('reads check-ins scoped to the session user and the day’s events', async () => {
    await getDayReflection()
    expect(mockCheckInWhere).toHaveBeenCalledWith(
      and(eq(checkIns.userId, USER_ID), inArray(checkIns.eventId, [EVENT_A, EVENT_B, EVENT_C])),
    )
  })

  it('builds each event field by field with what its check-in says', async () => {
    mockCheckInWhere.mockResolvedValue([
      { eventId: EVENT_A, routeId: null, results: wholeEventResults('did', 'felt strong') },
      { eventId: EVENT_B, routeId: 'main', results: [{ itemId: 'squat', status: 'skipped' }] },
    ])
    expect(await getDayReflection()).toEqual({
      dayLabel: 'Monday, December 7',
      date: '2026-12-07',
      rating: null,
      events: [
        {
          id: EVENT_A,
          title: 'Gym',
          timeLabel: '9:00 AM',
          answer: 'did',
          note: 'felt strong',
          checkedIn: true,
          sessionCheckIn: false,
        },
        {
          id: EVENT_B,
          title: 'Deep work',
          timeLabel: '2:00 PM',
          answer: 'didnt',
          note: '',
          checkedIn: true,
          sessionCheckIn: true,
        },
        {
          id: EVENT_C,
          title: 'Review',
          timeLabel: 'All day',
          answer: null,
          note: '',
          checkedIn: false,
          sessionCheckIn: false,
        },
      ],
    })
  })

  it('reports a stored check-in that no longer parses and reads it as unanswered', async () => {
    mockCheckInWhere.mockResolvedValue([
      { eventId: EVENT_B, routeId: 'main', results: [{ itemId: 'squat', status: 'bogus' }] },
    ])
    const reflection = await getDayReflection()
    expect(reflection!.events[1]).toMatchObject({
      answer: null,
      checkedIn: false,
      sessionCheckIn: true,
    })
    expect(reportMessage).toHaveBeenCalledWith(expect.stringContaining(EVENT_B))
  })

  it('skips the check-in read on an empty day', async () => {
    mockEventLimit.mockResolvedValue([])
    expect(await getDayReflection()).toEqual({
      dayLabel: 'Monday, December 7',
      date: '2026-12-07',
      rating: null,
      events: [],
    })
    expect(mockCheckInWhere).not.toHaveBeenCalled()
  })

  it('reads the session user’s rating for the viewer’s local date, not the UTC one', async () => {
    mockRatingWhere.mockResolvedValue([{ rating: 4 }])
    const reflection = await getDayReflection()
    expect(mockRatingWhere).toHaveBeenCalledWith(
      and(eq(dayRatings.userId, USER_ID), eq(dayRatings.date, '2026-12-07')),
    )
    expect(reflection).toMatchObject({ date: '2026-12-07', rating: 4 })
  })

  // The day note is never sent to Cy: this reflection is what the check-in chat's
  // prefill is built from (buildReflectionPrompt), and it reads the rating alone.
  it('never selects the day note, so Cy’s prefill cannot contain it', async () => {
    const NOTE = 'a private note about the day'
    // Even a driver that handed back the whole row must not leak it.
    mockRatingWhere.mockResolvedValue([{ rating: 4, note: NOTE }])
    const reflection = (await getDayReflection())!
    const ratingSelects = mockSelect.mock.calls
      .map(([fields]) => fields as Record<string, unknown>)
      .filter((fields) =>
        Object.values(fields).some((col) => String(col).startsWith('dayRatings.')),
      )
    expect(ratingSelects).toEqual([{ rating: dayRatings.rating }])
    expect(JSON.stringify(reflection)).not.toContain(NOTE)
    expect('note' in reflection).toBe(false)
    expect(buildReflectionPrompt(reflection)).not.toContain(NOTE)
  })

  it('reads the rating on an empty day too', async () => {
    mockEventLimit.mockResolvedValue([])
    mockRatingWhere.mockResolvedValue([{ rating: 2 }])
    expect(await getDayReflection()).toMatchObject({ rating: 2, events: [] })
  })

  it('reports a stored rating out of range and reads it as unrated', async () => {
    mockRatingWhere.mockResolvedValue([{ rating: 9 }])
    expect(await getDayReflection()).toMatchObject({ rating: null })
    expect(reportMessage).toHaveBeenCalledWith(expect.stringContaining('day rating'))
  })
})
