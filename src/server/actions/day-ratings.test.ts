import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockOnConflict = vi.hoisted(() => vi.fn())
const mockValues = vi.hoisted(() => vi.fn().mockReturnValue({ onConflictDoUpdate: mockOnConflict }))
const mockInsert = vi.hoisted(() => vi.fn().mockReturnValue({ values: mockValues }))
const mockDeleteWhere = vi.hoisted(() => vi.fn())
const mockDelete = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockDeleteWhere }))
const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockUpdateWhere }))
const mockUpdate = vi.hoisted(() => vi.fn().mockReturnValue({ set: mockUpdateSet }))
const mockSelectWhere = vi.hoisted(() => vi.fn())
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: vi.fn() } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn() }))
vi.mock('@/db', () => ({
  db: { insert: mockInsert, delete: mockDelete, update: mockUpdate, select: mockSelect },
}))
vi.mock('@/db/schema', () => ({
  dayRatings: {
    userId: 'dayRatings.userId',
    date: 'dayRatings.date',
    rating: 'dayRatings.rating',
    note: 'dayRatings.note',
  },
  users: { id: 'users.id', birthYear: 'users.birthYear' },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
}))

import { auth } from '@/auth'
import { ratelimit } from '@/lib/redis'
import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { dayRatings, users } from '@/db/schema'
import { FUTURE_DATE_ERROR, STALE_DATE_ERROR } from '@/lib/day-rating'
import { clearDayRating, readDayNote, setBirthYear, setDayRating } from './day-ratings'

const USER_ID = 'user-1'
// 03:00 UTC on Dec 8 is still Monday Dec 7 in New York: "today" is the viewer's.
const NOW = new Date('2026-12-08T03:00:00Z')
const TODAY = '2026-12-07'

function signIn(id: string | null = USER_ID): void {
  vi.mocked(auth).mockResolvedValue((id === null ? null : { user: { id } }) as never)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(NOW)
  signIn()
  vi.mocked(ratelimit.limit).mockResolvedValue({ success: true } as never)
  vi.mocked(getViewerTimeZone).mockResolvedValue('America/New_York')
  mockOnConflict.mockResolvedValue(undefined)
  mockDeleteWhere.mockResolvedValue(undefined)
  mockUpdateWhere.mockResolvedValue(undefined)
  mockSelectWhere.mockResolvedValue([{ note: 'slept well' }])
})

afterEach(() => {
  vi.useRealTimers()
})

describe('setDayRating', () => {
  it('refuses a signed-out caller before any write', async () => {
    signIn(null)
    expect(await setDayRating({ date: TODAY, rating: 4 })).toEqual({ error: 'Unauthorized' })
    expect(ratelimit.limit).not.toHaveBeenCalled()
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('upserts the session user’s rating for the date on (user_id, date)', async () => {
    expect(await setDayRating({ date: TODAY, rating: 4 })).toEqual({
      data: { date: TODAY, rating: 4 },
    })
    expect(mockInsert).toHaveBeenCalledWith(dayRatings)
    expect(mockValues).toHaveBeenCalledWith({
      userId: USER_ID,
      date: TODAY,
      rating: 4,
      // A new row starts with no note; the update below never names it.
      note: null,
      createdAt: NOW,
      updatedAt: NOW,
    })
    expect(mockOnConflict).toHaveBeenCalledWith({
      target: [dayRatings.userId, dayRatings.date],
      set: { rating: 4, updatedAt: NOW },
    })
    expect(revalidatePath).toHaveBeenCalledWith('/check-in')
    expect(revalidatePath).not.toHaveBeenCalledWith('/reflections')
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
  })

  it('saves the caller’s note with the rating, for the session user only', async () => {
    expect(await setDayRating({ date: TODAY, rating: 4, note: ' slept well ' })).toEqual({
      data: { date: TODAY, rating: 4 },
    })
    expect(mockValues).toHaveBeenCalledWith(
      expect.objectContaining({ userId: USER_ID, note: 'slept well' }),
    )
    expect(mockOnConflict).toHaveBeenCalledWith({
      target: [dayRatings.userId, dayRatings.date],
      set: { rating: 4, note: 'slept well', updatedAt: NOW },
    })
  })

  it('a note never skips the sign-in or the rate limit', async () => {
    signIn(null)
    expect(await setDayRating({ date: TODAY, rating: 4, note: 'x' })).toEqual({
      error: 'Unauthorized',
    })
    signIn()
    vi.mocked(ratelimit.limit).mockResolvedValue({ success: false } as never)
    expect(await setDayRating({ date: TODAY, rating: 4, note: 'x' })).toEqual({
      error: 'Too many requests',
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('rejects a userId in the payload: identity comes only from auth()', async () => {
    const result = await setDayRating({ date: TODAY, rating: 4, userId: 'user-2' })
    expect(result).toHaveProperty('error')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('always writes the session user, never another', async () => {
    signIn('user-2')
    await setDayRating({ date: TODAY, rating: 2 })
    expect(mockValues).toHaveBeenCalledWith(expect.objectContaining({ userId: 'user-2' }))
  })

  it.each([
    [{ date: TODAY, rating: 0 }],
    [{ date: TODAY, rating: 6 }],
    [{ date: TODAY, rating: 2.5 }],
    [{ date: 'yesterday', rating: 3 }],
    [null],
    ['3'],
  ])('rejects invalid input %j', async (input) => {
    const result = await setDayRating(input)
    expect(result).toHaveProperty('error')
    expect((result as { error: unknown }).error).not.toBe('Unauthorized')
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('refuses tomorrow in the viewer’s zone (already tomorrow in UTC is fine)', async () => {
    expect(await setDayRating({ date: '2026-12-08', rating: 3 })).toEqual({
      error: FUTURE_DATE_ERROR,
    })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('allows day 30 back in the viewer’s zone and refuses day 31', async () => {
    // TODAY is Dec 7 in New York (Dec 8 in UTC): day 30 back is Nov 7.
    expect(await setDayRating({ date: '2026-11-07', rating: 3 })).toEqual({
      data: { date: '2026-11-07', rating: 3 },
    })
    expect(mockValues).toHaveBeenCalledTimes(1)
    expect(await setDayRating({ date: '2026-11-06', rating: 3 })).toEqual({
      error: STALE_DATE_ERROR,
    })
    expect(mockValues).toHaveBeenCalledTimes(1)
  })

  it('refuses when rate limited', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValue({ success: false } as never)
    expect(await setDayRating({ date: TODAY, rating: 4 })).toEqual({ error: 'Too many requests' })
    expect(mockInsert).not.toHaveBeenCalled()
  })

  it('fails OPEN when the limiter is down: your own data, no AI cost', async () => {
    vi.mocked(ratelimit.limit).mockRejectedValue(new Error('redis down'))
    expect(await setDayRating({ date: TODAY, rating: 4 })).toHaveProperty('data')
  })

  it('logs a DB failure and returns an error, never throws', async () => {
    mockOnConflict.mockRejectedValue(new Error('db down'))
    expect(await setDayRating({ date: TODAY, rating: 4 })).toEqual({
      error: 'Failed to save rating',
    })
    expect(logger.error).toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('clearDayRating', () => {
  it('refuses a signed-out caller', async () => {
    signIn(null)
    expect(await clearDayRating({ date: TODAY })).toEqual({ error: 'Unauthorized' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('deletes only the session user’s row for the date', async () => {
    expect(await clearDayRating({ date: TODAY })).toEqual({ data: { date: TODAY } })
    expect(mockDelete).toHaveBeenCalledWith(dayRatings)
    expect(mockDeleteWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: dayRatings.userId, val: USER_ID },
        { op: 'eq', col: dayRatings.date, val: TODAY },
      ],
    })
    expect(revalidatePath).toHaveBeenCalledWith('/check-in')
    expect(revalidatePath).not.toHaveBeenCalledWith('/reflections')
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
  })

  it('rejects extra keys and bad dates', async () => {
    expect(await clearDayRating({ date: TODAY, userId: 'user-2' })).toHaveProperty('error')
    expect(await clearDayRating({ date: '12/07/2026' })).toHaveProperty('error')
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('applies the same date window: day 30 back clears, day 31 is refused', async () => {
    expect(await clearDayRating({ date: '2026-12-08' })).toEqual({ error: FUTURE_DATE_ERROR })
    expect(await clearDayRating({ date: '2026-11-06' })).toEqual({ error: STALE_DATE_ERROR })
    expect(mockDelete).not.toHaveBeenCalled()
    expect(await clearDayRating({ date: '2026-11-07' })).toEqual({ data: { date: '2026-11-07' } })
    expect(mockDelete).toHaveBeenCalledTimes(1)
  })

  it('refuses when rate limited', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValue({ success: false } as never)
    expect(await clearDayRating({ date: TODAY })).toEqual({ error: 'Too many requests' })
  })

  it('logs a DB failure and returns an error', async () => {
    mockDeleteWhere.mockRejectedValue(new Error('db down'))
    expect(await clearDayRating({ date: TODAY })).toEqual({ error: 'Failed to clear rating' })
    expect(logger.error).toHaveBeenCalled()
  })
})

describe('readDayNote', () => {
  // A day long past the edit window: reading is not bound to it.
  const OLD_DAY = '2026-03-01'

  it('refuses a signed-out caller before any read', async () => {
    signIn(null)
    expect(await readDayNote({ date: OLD_DAY })).toEqual({ error: 'Unauthorized' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('reads the note column alone, for the session user and that one day', async () => {
    expect(await readDayNote({ date: OLD_DAY })).toEqual({ data: { note: 'slept well' } })
    expect(mockSelect).toHaveBeenCalledTimes(1)
    expect(mockSelect).toHaveBeenCalledWith({ note: dayRatings.note })
    expect(mockSelectFrom).toHaveBeenCalledWith(dayRatings)
    expect(mockSelectWhere).toHaveBeenCalledWith({
      op: 'and',
      args: [
        { op: 'eq', col: dayRatings.userId, val: USER_ID },
        { op: 'eq', col: dayRatings.date, val: OLD_DAY },
      ],
    })
  })

  it('reads an unrated day, or a rated one without a note, as no note', async () => {
    mockSelectWhere.mockResolvedValueOnce([])
    expect(await readDayNote({ date: OLD_DAY })).toEqual({ data: { note: null } })
    mockSelectWhere.mockResolvedValueOnce([{ note: null }])
    expect(await readDayNote({ date: OLD_DAY })).toEqual({ data: { note: null } })
  })

  it('rejects a userId in the payload: identity comes only from auth()', async () => {
    const result = await readDayNote({ date: OLD_DAY, userId: 'user-2' })
    expect(result).toHaveProperty('error')
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('rejects a missing, malformed or impossible date before any read', async () => {
    for (const input of [undefined, null, {}, { date: '03/01/2026' }, { date: '2026-02-30' }]) {
      expect(await readDayNote(input)).toHaveProperty('error')
    }
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('refuses when rate limited', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValue({ success: false } as never)
    expect(await readDayNote({ date: OLD_DAY })).toEqual({ error: 'Too many requests' })
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('logs a DB failure without the date or any note, and returns an error', async () => {
    const failure = new Error('db down')
    mockSelectWhere.mockRejectedValueOnce(failure)
    expect(await readDayNote({ date: OLD_DAY })).toEqual({ error: 'Failed to load note' })
    expect(logger.error).toHaveBeenCalledWith({ error: failure }, 'readDayNote failed')
  })

  it('changes nothing: no write and no revalidation', async () => {
    await readDayNote({ date: OLD_DAY })
    expect(mockInsert).not.toHaveBeenCalled()
    expect(mockDelete).not.toHaveBeenCalled()
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})

describe('setBirthYear', () => {
  it('refuses a signed-out caller', async () => {
    signIn(null)
    expect(await setBirthYear(1990)).toEqual({ error: 'Unauthorized' })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('stores a year in bounds on the session user only', async () => {
    expect(await setBirthYear(1990)).toEqual({ data: { birthYear: 1990 } })
    expect(mockUpdate).toHaveBeenCalledWith(users)
    expect(mockUpdateSet).toHaveBeenCalledWith({ birthYear: 1990 })
    expect(mockUpdateWhere).toHaveBeenCalledWith({ op: 'eq', col: users.id, val: USER_ID })
    expect(revalidatePath).toHaveBeenCalledWith('/check-in')
    expect(revalidatePath).not.toHaveBeenCalledWith('/reflections')
    expect(revalidatePath).toHaveBeenCalledWith('/settings')
  })

  it('clears it with null', async () => {
    expect(await setBirthYear(null)).toEqual({ data: { birthYear: null } })
    expect(mockUpdateSet).toHaveBeenCalledWith({ birthYear: null })
  })

  it.each([[1905], [2014], [1990.5], ['1990'], [undefined], [{ year: 1990 }]])(
    'rejects %j (2026: 1906..2013 only)',
    async (value) => {
      expect(await setBirthYear(value)).toHaveProperty('error')
      expect(mockUpdate).not.toHaveBeenCalled()
    },
  )

  it('refuses when rate limited', async () => {
    vi.mocked(ratelimit.limit).mockResolvedValue({ success: false } as never)
    expect(await setBirthYear(1990)).toEqual({ error: 'Too many requests' })
  })

  it('logs a DB failure and returns an error', async () => {
    mockUpdateWhere.mockRejectedValue(new Error('db down'))
    expect(await setBirthYear(1990)).toEqual({ error: 'Failed to save birth year' })
    expect(logger.error).toHaveBeenCalled()
  })
})

describe('module boundary', () => {
  it("is a 'use server' file exporting only async functions", async () => {
    const source = readFileSync(join(__dirname, 'day-ratings.ts'), 'utf8')
    expect(source.startsWith("'use server'")).toBe(true)
    const mod = await import('./day-ratings')
    for (const value of Object.values(mod)) {
      expect(value).toBeTypeOf('function')
      expect((value as () => unknown).constructor.name).toBe('AsyncFunction')
    }
  })
})
