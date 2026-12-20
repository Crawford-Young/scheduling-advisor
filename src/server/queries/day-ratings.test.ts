import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockRatingOrderBy = vi.hoisted(() => vi.fn())
const mockRatingWhere = vi.hoisted(() => vi.fn().mockReturnValue({ orderBy: mockRatingOrderBy }))
const mockUserLimit = vi.hoisted(() => vi.fn())
const mockUserWhere = vi.hoisted(() => vi.fn().mockReturnValue({ limit: mockUserLimit }))
const mockFrom = vi.hoisted(() => vi.fn())
const mockNoteWhere = vi.hoisted(() => vi.fn())
const mockNoteFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockNoteWhere }))
const mockSelect = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  dayRatings: {
    userId: 'dayRatings.userId',
    date: 'dayRatings.date',
    rating: 'dayRatings.rating',
    note: 'dayRatings.note',
  },
  users: { id: 'users.id', birthYear: 'users.birthYear', createdAt: 'users.createdAt' },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gte: vi.fn((col: unknown, val: unknown) => ({ op: 'gte', col, val })),
  lte: vi.fn((col: unknown, val: unknown) => ({ op: 'lte', col, val })),
  asc: vi.fn((col: unknown) => ({ op: 'asc', col })),
  isNotNull: vi.fn((col: unknown) => ({ op: 'isNotNull', col })),
  or: vi.fn((...args: unknown[]) => ({ op: 'or', args })),
  exists: vi.fn((subquery: unknown) => ({ op: 'exists', subquery })),
}))

import { auth } from '@/auth'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { reportMessage } from '@/lib/report-error'
import { dayRatings, users } from '@/db/schema'
import { and, asc, eq, exists, gte, isNotNull, lte, or } from 'drizzle-orm'
import { getDayNote, getYourDays } from './day-ratings'

const USER_ID = 'user-1'
// 03:00 UTC on Dec 8 is still Monday Dec 7 in New York.
const NOW = new Date('2026-12-08T03:00:00Z')
const TODAY = '2026-12-07'
// HEATMAP_DAYS (371) back, today included.
const FIRST_DAY = '2025-12-02'
const JOINED_AT = new Date('2026-06-15T12:00:00Z')
const JOINED = '2026-06-15'
// RATING_EDIT_DAYS_BACK (30) before today: the oldest day the sheet can open.
const FIRST_NOTE_DAY = '2026-11-07'

function signIn(id: string | null = USER_ID): void {
  vi.mocked(auth).mockResolvedValue((id === null ? null : { user: { id } }) as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  signIn()
  vi.mocked(getViewerTimeZone).mockResolvedValue('America/New_York')
  // The note read is its own select: the only one that names the note column.
  mockSelect.mockImplementation((fields: object) =>
    'note' in fields ? { from: mockNoteFrom } : { from: mockFrom },
  )
  mockNoteWhere.mockResolvedValue([{ date: '2026-12-01', note: 'slept well' }])
  mockFrom.mockImplementation((table: unknown) =>
    table === users ? { where: mockUserWhere } : { where: mockRatingWhere },
  )
  mockRatingOrderBy.mockResolvedValue([
    { date: '2026-12-01', rating: 2 },
    { date: TODAY, rating: 5 },
  ])
  mockUserLimit.mockResolvedValue([{ birthYear: 1990, createdAt: JOINED_AT }])
})

afterEach(() => {
  vi.useRealTimers()
})

describe('getYourDays', () => {
  it('returns null when signed out, before any read', async () => {
    signIn(null)
    expect(await getYourDays()).toBeNull()
    expect(mockSelect).not.toHaveBeenCalled()
  })

  // One select reads the last year of local days, or every rating once a birth
  // year is set (the life-in-weeks grid), so the page needs no second round trip.
  it('reads only the session user’s ratings: the last year of local days, or all once a birth year is set, oldest first', async () => {
    await getYourDays()
    expect(mockSelect).toHaveBeenCalledWith({ date: dayRatings.date, rating: dayRatings.rating })
    expect(mockRatingWhere).toHaveBeenCalledTimes(1)
    expect(mockRatingWhere).toHaveBeenCalledWith(
      and(
        eq(dayRatings.userId, USER_ID),
        or(
          and(gte(dayRatings.date, FIRST_DAY), lte(dayRatings.date, TODAY)),
          exists(expect.anything()),
        ),
      ),
    )
    expect(mockRatingOrderBy).toHaveBeenCalledWith(asc(dayRatings.date))
  })

  it('widens to the whole history only when the session user’s birth year is set', async () => {
    await getYourDays()
    expect(mockSelect).toHaveBeenCalledWith({ id: users.id })
    expect(mockUserWhere).toHaveBeenCalledWith(
      and(eq(users.id, USER_ID), isNotNull(users.birthYear)),
    )
    expect(exists).toHaveBeenCalledWith({ limit: mockUserLimit })
  })

  it('never reads the note with the ratings, the whole history included', async () => {
    await getYourDays()
    const shapes = mockSelect.mock.calls.map(([fields]) => Object.keys(fields as object).join())
    expect(shapes.sort()).toEqual(['birthYear,createdAt', 'date,note', 'date,rating', 'id'])
  })

  it('reads only the session user’s birth year and sign-up instant', async () => {
    await getYourDays()
    expect(mockSelect).toHaveBeenCalledWith({
      birthYear: users.birthYear,
      createdAt: users.createdAt,
    })
    expect(mockUserWhere).toHaveBeenCalledWith(eq(users.id, USER_ID))
    expect(mockUserLimit).toHaveBeenCalledWith(1)
  })

  it('returns today, the span start, the ratings and the birth year', async () => {
    expect(await getYourDays()).toEqual({
      today: TODAY,
      from: FIRST_DAY,
      ratings: [
        { date: '2026-12-01', rating: 2 },
        { date: TODAY, rating: 5 },
      ],
      notes: { '2026-12-01': 'slept well' },
      birthYear: 1990,
      joined: JOINED,
    })
  })

  it('reads the session user’s notes only for the days the sheet can open', async () => {
    await getYourDays()
    expect(mockSelect).toHaveBeenCalledWith({ date: dayRatings.date, note: dayRatings.note })
    expect(mockNoteFrom).toHaveBeenCalledWith(dayRatings)
    expect(mockNoteWhere).toHaveBeenCalledWith(
      and(
        eq(dayRatings.userId, USER_ID),
        gte(dayRatings.date, FIRST_NOTE_DAY),
        lte(dayRatings.date, TODAY),
        isNotNull(dayRatings.note),
      ),
    )
  })

  it('keeps the note out of the ratings list, which the views draw as squares', async () => {
    const days = (await getYourDays())!
    for (const day of days.ratings) expect(Object.keys(day)).toEqual(['date', 'rating'])
  })

  it('reads no notes as an empty map and skips a null one', async () => {
    mockNoteWhere.mockResolvedValue([{ date: '2026-12-02', note: null }])
    expect((await getYourDays())!.notes).toEqual({})
  })

  it('dates the sign-up in the viewer’s zone, not UTC', async () => {
    // 02:00 UTC on 1 March is still 28 February in New York.
    mockUserLimit.mockResolvedValue([
      { birthYear: null, createdAt: new Date('2026-03-01T02:00:00Z') },
    ])
    expect(await getYourDays()).toMatchObject({ joined: '2026-02-28' })
  })

  it('reads a missing user row or unset birth year as null', async () => {
    mockUserLimit.mockResolvedValue([])
    expect(await getYourDays()).toMatchObject({ birthYear: null, joined: null })
    mockUserLimit.mockResolvedValue([{ birthYear: null, createdAt: JOINED_AT }])
    expect(await getYourDays()).toMatchObject({ birthYear: null })
  })

  it('drops and reports a stored rating out of range', async () => {
    mockRatingOrderBy.mockResolvedValue([
      { date: '2026-12-01', rating: 0 },
      { date: TODAY, rating: 3 },
    ])
    expect((await getYourDays())!.ratings).toEqual([{ date: TODAY, rating: 3 }])
    expect(reportMessage).toHaveBeenCalledWith(expect.stringContaining('2026-12-01'))
  })
})

describe('getDayNote', () => {
  it('returns null when signed out, before any read', async () => {
    signIn(null)
    expect(await getDayNote(TODAY)).toBeNull()
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('reads the note column alone, for the session user and that one day', async () => {
    mockNoteWhere.mockResolvedValue([{ note: 'long walk' }])
    expect(await getDayNote(TODAY)).toBe('long walk')
    expect(mockSelect).toHaveBeenCalledTimes(1)
    expect(mockSelect).toHaveBeenCalledWith({ note: dayRatings.note })
    expect(mockNoteFrom).toHaveBeenCalledWith(dayRatings)
    expect(mockNoteWhere).toHaveBeenCalledWith(
      and(eq(dayRatings.userId, USER_ID), eq(dayRatings.date, TODAY)),
    )
  })

  it('reads an unrated day, or a rated one without a note, as null', async () => {
    mockNoteWhere.mockResolvedValue([])
    expect(await getDayNote(TODAY)).toBeNull()
    mockNoteWhere.mockResolvedValue([{ note: null }])
    expect(await getDayNote(TODAY)).toBeNull()
  })
})
