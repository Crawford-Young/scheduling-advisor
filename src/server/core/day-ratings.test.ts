import { beforeEach, describe, expect, it, vi } from 'vitest'

// The userId-parameter core (cybond-specs#37): identity is the caller's
// argument and "today" is the caller's too, because the MCP path has no `tz`
// cookie. The full behaviour is pinned through the action wrapper in
// src/server/actions/day-ratings.test.ts; these cases pin the core's own
// contract.

const mockOnConflict = vi.hoisted(() => vi.fn())
const mockValues = vi.hoisted(() => vi.fn())
const mockInsert = vi.hoisted(() => vi.fn())
const mockReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())

const mockAuth = vi.hoisted(() => vi.fn())
const mockCheckRateLimit = vi.hoisted(() => vi.fn())
const mockViewerTimeZone = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: mockAuth }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: mockCheckRateLimit }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: mockViewerTimeZone }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({ db: { insert: mockInsert, update: mockUpdate } }))
vi.mock('@/db/schema', () => ({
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
  sql: vi.fn((_strings: TemplateStringsArray, ...values: unknown[]) => ({ op: 'sql', values })),
}))

import { DrizzleQueryError } from 'drizzle-orm/errors'
import { revalidatePath } from 'next/cache'
import { dayRatings } from '@/db/schema'
import { logger } from '@/lib/logger'
import {
  FUTURE_DATE_ERROR,
  MAX_DAY_NOTE_LENGTH,
  NOTE_SURROGATE_ERROR,
  STALE_DATE_ERROR,
} from '@/lib/day-rating'
import { DAY_CHANGED_ERROR, INVALID_TODAY_ERROR, setDayRatingFor } from '@/server/core/day-ratings'

const USER_B = 'user-b'
const TODAY = '2026-12-07'

beforeEach(() => {
  vi.resetAllMocks()
  mockValues.mockReturnValue({ onConflictDoUpdate: mockOnConflict })
  mockInsert.mockReturnValue({ values: mockValues })
  mockOnConflict.mockResolvedValue(undefined)
  mockUpdate.mockReturnValue({ set: mockUpdateSet })
  mockUpdateSet.mockReturnValue({ where: mockUpdateWhere })
  mockUpdateWhere.mockReturnValue({ returning: mockReturning })
  mockReturning.mockResolvedValue([{ date: TODAY }])
})

describe('setDayRatingFor', () => {
  it('takes identity and today from its arguments: no session, limiter or cookie read', async () => {
    expect(await setDayRatingFor(USER_B, { date: TODAY, rating: 4 }, TODAY)).toEqual({
      data: { date: TODAY, rating: 4 },
    })
    expect(mockAuth).not.toHaveBeenCalled()
    expect(mockCheckRateLimit).not.toHaveBeenCalled()
    expect(mockViewerTimeZone).not.toHaveBeenCalled()
  })

  it('upserts the given user’s row on (user_id, date), so it can never land on another user', async () => {
    await setDayRatingFor(USER_B, { date: TODAY, rating: 2 }, TODAY)
    expect(mockInsert).toHaveBeenCalledWith(dayRatings)
    expect(mockValues).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_B, date: TODAY, rating: 2 }),
    )
    expect(mockOnConflict).toHaveBeenCalledWith(
      expect.objectContaining({ target: [dayRatings.userId, dayRatings.date] }),
    )
    expect(revalidatePath).toHaveBeenCalledWith('/check-in')
    expect(revalidatePath).not.toHaveBeenCalledWith('/reflections')
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
  })

  it('runs the strict parse itself: another user’s id in the input is refused, no write', async () => {
    const result = await setDayRatingFor(
      USER_B,
      { date: TODAY, rating: 4, userId: 'user-a' },
      TODAY,
    )
    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('applies the window rule against the today it was given', async () => {
    expect(await setDayRatingFor(USER_B, { date: '2026-12-08', rating: 3 }, TODAY)).toEqual({
      error: FUTURE_DATE_ERROR,
    })
    expect(await setDayRatingFor(USER_B, { date: '2026-11-06', rating: 3 }, TODAY)).toEqual({
      error: STALE_DATE_ERROR,
    })
    expect(mockInsert).not.toHaveBeenCalled()
    // The same date is in the window for a caller whose today is a day later.
    expect(await setDayRatingFor(USER_B, { date: '2026-12-08', rating: 3 }, '2026-12-08')).toEqual({
      data: { date: '2026-12-08', rating: 3 },
    })
  })

  it('saves a note beside the rating, trimmed, for the given user only', async () => {
    const result = await setDayRatingFor(
      USER_B,
      { date: TODAY, rating: 4, note: '  slept well ' },
      TODAY,
    )
    // The note is never echoed back: the result is the rating alone.
    expect(result).toEqual({ data: { date: TODAY, rating: 4 } })
    expect(mockValues).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_B, date: TODAY, rating: 4, note: 'slept well' }),
    )
    expect(mockOnConflict.mock.calls[0]![0].set).toMatchObject({ rating: 4, note: 'slept well' })
  })

  it('leaves an existing note untouched when the input has no note field', async () => {
    await setDayRatingFor(USER_B, { date: TODAY, rating: 2 }, TODAY)
    // A new row starts with no note; an existing row's note is not in the update.
    expect(mockValues).toHaveBeenCalledWith(expect.objectContaining({ note: null }))
    const { set } = mockOnConflict.mock.calls[0]![0]
    expect(set).toMatchObject({ rating: 2 })
    expect('note' in set).toBe(false)
  })

  it.each([[''], ['  '], [null]])('clears the note when sent %j', async (note) => {
    await setDayRatingFor(USER_B, { date: TODAY, rating: 2, note }, TODAY)
    expect(mockValues).toHaveBeenCalledWith(expect.objectContaining({ note: null }))
    const { set } = mockOnConflict.mock.calls[0]![0]
    expect(set).toMatchObject({ rating: 2, note: null })
  })

  it('refuses a note over the cap before any write', async () => {
    const note = 'a'.repeat(MAX_DAY_NOTE_LENGTH + 1)
    expect(await setDayRatingFor(USER_B, { date: TODAY, rating: 2, note }, TODAY)).toHaveProperty(
      'error',
    )
    expect(mockInsert).not.toHaveBeenCalled()
  })

  // `dayRatingDateError` compares day counts: a `today` that is not a date
  // makes the count NaN, and NaN is neither "future" nor "stale".
  it.each(['', 'garbage', '2026-13-40', '2026-12-07T00:00:00Z', '12/07/2026'])(
    'fails closed on a malformed today (%j): no write, even for a date far outside the window',
    async (today) => {
      for (const date of [TODAY, '2020-01-01', '2099-01-01']) {
        expect(await setDayRatingFor(USER_B, { date, rating: 3 }, today)).toEqual({
          error: INVALID_TODAY_ERROR,
        })
      }
      expect(mockInsert).not.toHaveBeenCalled()
      expect(revalidatePath).not.toHaveBeenCalled()
    },
  )

  it('logs a DB failure and returns an error, never a throw', async () => {
    mockOnConflict.mockRejectedValue(new Error('db down'))
    expect(await setDayRatingFor(USER_B, { date: TODAY, rating: 4 }, TODAY)).toEqual({
      error: 'Failed to save rating',
    })
    expect(logger.error).toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('logs only the class name of a failure: a driver error carries the note it was writing', async () => {
    const failure = Object.assign(new Error('Failed query: insert ... params: long walk'), {
      name: 'DrizzleQueryError',
      params: [USER_B, TODAY, 4, 'long walk'],
    })
    mockOnConflict.mockRejectedValue(failure)

    await setDayRatingFor(USER_B, { date: TODAY, rating: 4, note: 'long walk' }, TODAY)

    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, errorName: 'DrizzleQueryError' },
      'setDayRating failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('long walk')
  })

  it('logs the driver error name of a drizzle-wrapped failure (#665)', async () => {
    mockOnConflict.mockRejectedValue(
      new DrizzleQueryError('select 1', [], new RangeError('driver failure')),
    )

    await setDayRatingFor(USER_B, { date: TODAY, rating: 4 }, TODAY)

    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, errorName: 'RangeError' },
      'setDayRating failed',
    )
  })

  it('logs a thrown value that is no Error as unknown', async () => {
    mockOnConflict.mockRejectedValue('long walk')

    await setDayRatingFor(USER_B, { date: TODAY, rating: 4 }, TODAY)

    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, errorName: 'unknown' },
      'setDayRating failed',
    )
  })

  it('names the note, not the rating, when a note save fails', async () => {
    mockOnConflict.mockRejectedValue(new Error('db down'))
    expect(
      await setDayRatingFor(USER_B, { date: TODAY, rating: 4, note: 'long walk' }, TODAY),
    ).toEqual({ error: 'Failed to save note' })
    expect(await setDayRatingFor(USER_B, { date: TODAY, rating: 4, note: null }, TODAY)).toEqual({
      error: 'Failed to save note',
    })
  })

  it('refuses a lone surrogate in the note before any write', async () => {
    const result = await setDayRatingFor(
      USER_B,
      { date: TODAY, rating: 4, note: 'a\uD800b' },
      TODAY,
    )
    expect(result).toMatchObject({ error: { fieldErrors: { note: [NOTE_SURROGATE_ERROR] } } })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('refuses a null character in the note before any write', async () => {
    const result = await setDayRatingFor(
      USER_B,
      { date: TODAY, rating: 4, note: 'a\u0000b' },
      TODAY,
    )
    expect(result).toMatchObject({ error: { fieldErrors: { note: [expect.any(String)] } } })
    expect(mockInsert).not.toHaveBeenCalled()
  })
})

// #268: a note save names the rating its tab last saw (`expectedRating`), so a
// stale tab cannot put back a rating changed elsewhere or re-create a cleared day.
describe('setDayRatingFor with an expected rating', () => {
  it('updates the given user’s day only while it still holds that rating, never inserting', async () => {
    const result = await setDayRatingFor(
      USER_B,
      { date: TODAY, rating: 3, note: ' a walk ', expectedRating: 3 },
      TODAY,
    )
    expect(result).toEqual({ data: { date: TODAY, rating: 3 } })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockUpdate).toHaveBeenCalledWith(dayRatings)
    expect(mockUpdateSet).toHaveBeenCalledWith(
      expect.objectContaining({ rating: 3, note: 'a walk', updatedAt: expect.any(Date) }),
    )
    expect(mockUpdateWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: dayRatings.userId, val: USER_B },
        { op: 'eq', col: dayRatings.date, val: TODAY },
        { op: 'eq', col: 'dayRatings.rating', val: 3 },
      ],
    })
    // Only the date comes back: never the note.
    expect(mockReturning).toHaveBeenCalledWith({ date: dayRatings.date })
    expect(revalidatePath).not.toHaveBeenCalledWith('/reflections')
  })

  it('leaves the note out of the update when the input has none', async () => {
    await setDayRatingFor(USER_B, { date: TODAY, rating: 4, expectedRating: 2 }, TODAY)
    const set = mockUpdateSet.mock.calls[0]![0]
    expect(set).toMatchObject({ rating: 4 })
    expect('note' in set).toBe(false)
  })

  it('refuses when the day no longer holds that rating or has none, and refreshes the views', async () => {
    mockReturning.mockResolvedValue([])
    expect(
      await setDayRatingFor(
        USER_B,
        { date: TODAY, rating: 3, note: 'a walk', expectedRating: 3 },
        TODAY,
      ),
    ).toEqual({ error: DAY_CHANGED_ERROR })
    expect(mockInsert).not.toHaveBeenCalled()
    // The tab that sent it gets the rating the server holds now.
    expect(revalidatePath).toHaveBeenCalledWith('/check-in')
    expect(revalidatePath).not.toHaveBeenCalledWith('/reflections')
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
  })

  it('logs only the class name of a failed conditional write and names the note', async () => {
    mockReturning.mockRejectedValue(
      Object.assign(new Error('Failed query: update ... params: long walk'), {
        name: 'DrizzleQueryError',
      }),
    )
    expect(
      await setDayRatingFor(
        USER_B,
        { date: TODAY, rating: 3, note: 'long walk', expectedRating: 3 },
        TODAY,
      ),
    ).toEqual({ error: 'Failed to save note' })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER_B, errorName: 'DrizzleQueryError' },
      'setDayRating failed',
    )
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('long walk')
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('still applies the window rule first', async () => {
    expect(
      await setDayRatingFor(USER_B, { date: '2026-11-06', rating: 3, expectedRating: 3 }, TODAY),
    ).toEqual({ error: STALE_DATE_ERROR })
    expect(mockUpdate).not.toHaveBeenCalled()
  })
})

// The merge itself is SQL: tests/integration/day-note-keeps-both.pg.test.ts.
describe('setDayRatingFor with the note a save started from', () => {
  const auto = { date: TODAY, rating: 3, note: 'new', expectedRating: 3, noteFrom: 'old' }

  it.each([[{}], [{ noteFrom: null, noteSent: 'ne' }], [{ note: null }]])(
    'writes one conditional statement and answers the note now stored: %j',
    async (part) => {
      mockReturning.mockResolvedValue([{ date: TODAY, note: 'other' }])
      expect(await setDayRatingFor(USER_B, { ...auto, ...part }, TODAY)).toEqual({
        data: { date: TODAY, rating: 3, note: 'other' },
      })
      expect(mockUpdate).toHaveBeenCalledTimes(1)
      expect(mockInsert).not.toHaveBeenCalled()
      expect(mockUpdateSet).toHaveBeenCalledWith(
        expect.objectContaining({ rating: 3, note: expect.objectContaining({ op: 'sql' }) }),
      )
      expect(mockReturning).toHaveBeenCalledWith({
        date: 'dayRatings.date',
        note: 'dayRatings.note',
      })
    },
  )

  it('answers a day changed elsewhere with the refusal alone', async () => {
    mockReturning.mockResolvedValue([])
    expect(await setDayRatingFor(USER_B, auto, TODAY)).toEqual({ error: DAY_CHANGED_ERROR })
  })

  it('logs no note when the write fails', async () => {
    mockReturning.mockRejectedValue(new Error('old new'))
    await setDayRatingFor(USER_B, auto, TODAY)
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toMatch(/old|new/)
  })
})
