import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/db'
import { dayRatings } from '@/db/schema'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { dayRatingDateError, setDayRatingSchema, type DayRating } from '@/lib/day-rating'

// The day-rating core (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable: the function takes
// the caller's `userId` as an argument, so it must only be called with an id
// already derived from a verified identity (`auth()` in the wrapper in
// src/server/actions/day-ratings.ts). The strict parse, the window rule and
// revalidation live here, so every caller shares one write path. A rating is
// the owner's alone: nothing here returns one to anyone but its caller. The
// optional day note rides the same write and is never returned at all.
// tests/unit/server-core-boundary.test.ts enforces the boundary.

const RATING_SAVE_FAILED = 'Failed to save rating'
const NOTE_SAVE_FAILED = 'Failed to save note'

interface DayRatingSet {
  readonly data: { readonly date: string; readonly rating: DayRating }
}
interface Failure {
  readonly error: unknown
}
export type SetDayRatingResult = DayRatingSet | Failure

/** The caller passed a `today` that is not a `YYYY-MM-DD` date: a server bug, never user input. */
export const INVALID_TODAY_ERROR = RATING_SAVE_FAILED

// Strict `YYYY-MM-DD`, the same rule the rated date passes.
const todaySchema = z.iso.date()

/**
 * Sets (or changes) `userId`'s rating for a local date in the window, and with
 * it the day's note: no `note` field leaves a saved note untouched, null or
 * blank clears it, text replaces it. `today`
 * is the caller's local date (`YYYY-MM-DD`), worked out by the caller on the
 * server: the web action reads the `tz` cookie zone, and a path with no cookie
 * passes its own. It is never a value a client chose.
 */
export async function setDayRatingFor(
  userId: string,
  input: unknown,
  today: string,
): Promise<SetDayRatingResult> {
  const parsed = setDayRatingSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  // The window rule compares day counts, and a `today` that is not a date
  // makes the count NaN, which is neither future nor stale: refuse it here.
  if (!todaySchema.safeParse(today).success) {
    logger.error({ today }, 'setDayRating was given a today that is not a date')
    return { error: INVALID_TODAY_ERROR }
  }
  const { date, rating, note } = parsed.data
  const dateError = dayRatingDateError(date, today)
  if (dateError !== null) return { error: dateError }

  const now = new Date()
  try {
    await db
      .insert(dayRatings)
      .values({ userId, date, rating, note: note ?? null, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [dayRatings.userId, dayRatings.date],
        set: note === undefined ? { rating, updatedAt: now } : { rating, note, updatedAt: now },
      })
  } catch (error) {
    // The name only: a driver error holds the statement and its bound values, a note included.
    logger.error({ userId, errorName: errorName(unwrapQueryError(error)) }, 'setDayRating failed')
    // A write that carried a note is a note save: the editor shows this as is.
    return { error: note === undefined ? RATING_SAVE_FAILED : NOTE_SAVE_FAILED }
  }
  revalidatePath('/check-in')
  revalidatePath('/reflections')
  revalidatePath('/calendar')
  return { data: { date, rating: rating as DayRating } }
}
