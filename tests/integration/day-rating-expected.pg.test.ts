import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The conditional day-rating write (#268) against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"): with
// `expectedRating` the write is one UPDATE that matches only while the day
// still holds that rating, and it never inserts. The match is the SQL's, so
// only revalidation is mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, eq } from 'drizzle-orm'
import { db } from '@/db'
import { dayRatings, users } from '@/db/schema'
import { DAY_CHANGED_ERROR, setDayRatingFor } from '@/server/core/day-ratings'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '26800000-0000-4000-8000-000000000268'
const OTHER = '26900000-0000-4000-8000-000000000269'
/** A fixed "today": the window rule is pure date arithmetic on it. */
const TODAY = '2026-06-15'
const DAY = '2026-06-14'
const EARLIER_DAY = '2026-06-13'
const RATED = 2
const CHANGED = 4
const NEW_RATING = 5

interface StoredDay {
  readonly rating: number
  readonly note: string | null
}

async function storedDay(userId: string, date = DAY): Promise<StoredDay | undefined> {
  const [row] = await db
    .select({ rating: dayRatings.rating, note: dayRatings.note })
    .from(dayRatings)
    .where(and(eq(dayRatings.userId, userId), eq(dayRatings.date, date)))
  return row
}

async function seedDay(
  userId: string,
  rating: number,
  note: string | null,
  date = DAY,
): Promise<void> {
  await db.insert(dayRatings).values({ userId, date, rating, note })
}

describe('setDayRatingFor with expectedRating on Postgres', () => {
  beforeAll(async () => {
    await resetDatabase()
    await db.insert(users).values([
      { id: OWNER, email: 'day-rating-owner@example.com' },
      { id: OTHER, email: 'day-rating-other@example.com' },
    ])
  })

  beforeEach(async () => {
    await db.delete(dayRatings)
  })

  it('updates the day while it still holds the expected rating', async () => {
    await seedDay(OWNER, RATED, 'before')

    const result = await setDayRatingFor(
      OWNER,
      { date: DAY, rating: RATED, note: 'after', expectedRating: RATED },
      TODAY,
    )

    expect(result).toEqual({ data: { date: DAY, rating: RATED } })
    expect(await storedDay(OWNER)).toEqual({ rating: RATED, note: 'after' })
  })

  it('carries a new rating with the note when the expected one matches', async () => {
    await seedDay(OWNER, RATED, null)

    const result = await setDayRatingFor(
      OWNER,
      { date: DAY, rating: NEW_RATING, note: 'kept', expectedRating: RATED },
      TODAY,
    )

    expect(result).toEqual({ data: { date: DAY, rating: NEW_RATING } })
    expect(await storedDay(OWNER)).toEqual({ rating: NEW_RATING, note: 'kept' })
  })

  it('refuses a write whose expected rating was changed elsewhere and leaves the row', async () => {
    // The sending tab saw RATED; another tab has since changed it to CHANGED.
    await seedDay(OWNER, CHANGED, 'from the other tab')

    const result = await setDayRatingFor(
      OWNER,
      { date: DAY, rating: RATED, note: 'stale', expectedRating: RATED },
      TODAY,
    )

    expect(result).toEqual({ error: DAY_CHANGED_ERROR })
    expect(await storedDay(OWNER)).toEqual({ rating: CHANGED, note: 'from the other tab' })
  })

  it('never re-creates a cleared day', async () => {
    const result = await setDayRatingFor(
      OWNER,
      { date: DAY, rating: RATED, note: 'stale', expectedRating: RATED },
      TODAY,
    )

    expect(result).toEqual({ error: DAY_CHANGED_ERROR })
    expect(await storedDay(OWNER)).toBeUndefined()
    expect(await db.select({ date: dayRatings.date }).from(dayRatings)).toEqual([])
  })

  it('matches only the caller’s own day, never another user’s with the same date', async () => {
    await seedDay(OTHER, RATED, 'theirs')

    const result = await setDayRatingFor(
      OWNER,
      { date: DAY, rating: RATED, note: 'mine', expectedRating: RATED },
      TODAY,
    )

    expect(result).toEqual({ error: DAY_CHANGED_ERROR })
    expect(await storedDay(OTHER)).toEqual({ rating: RATED, note: 'theirs' })
    expect(await storedDay(OWNER)).toBeUndefined()
  })

  it('updates only the named day, never the caller’s other day with the same rating', async () => {
    await seedDay(OWNER, RATED, 'today', DAY)
    await seedDay(OWNER, RATED, 'earlier', EARLIER_DAY)

    const result = await setDayRatingFor(
      OWNER,
      { date: DAY, rating: NEW_RATING, note: 'changed', expectedRating: RATED },
      TODAY,
    )

    expect(result).not.toHaveProperty('error')
    expect(await storedDay(OWNER)).toEqual({ rating: NEW_RATING, note: 'changed' })
    expect(await storedDay(OWNER, EARLIER_DAY)).toEqual({ rating: RATED, note: 'earlier' })
  })
})
