import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { db } from '@/db'
import { dayRatings } from '@/db/schema'
import { logger } from '@/lib/logger'
import { dayRatingDateError, setDayRatingSchema, type DayRating } from '@/lib/day-rating'

// The day-rating core (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable: the function takes
// the caller's `userId` as an argument, so it must only be called with an id
// already derived from a verified identity (`auth()` in the wrapper in
// src/server/actions/day-ratings.ts). The strict parse, the window rule and
// revalidation live here, so every caller shares one write path. A rating is
// the owner's alone: nothing here returns one to anyone but its caller.
// tests/unit/server-core-boundary.test.ts enforces the boundary.

export type SetDayRatingResult = { data: { date: string; rating: DayRating } } | { error: unknown }

const SAVE_FAILED = 'Failed to save rating'

/** The caller passed a `today` that is not a `YYYY-MM-DD` date: a server bug, never user input. */
export const INVALID_TODAY_ERROR = SAVE_FAILED

// Strict `YYYY-MM-DD`, the same rule the rated date passes.
const todaySchema = z.iso.date()

/**
 * Sets (or changes) `userId`'s rating for a local date in the window. `today`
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
  const { date, rating } = parsed.data
  const dateError = dayRatingDateError(date, today)
  if (dateError !== null) return { error: dateError }

  const now = new Date()
  try {
    await db
      .insert(dayRatings)
      .values({ userId, date, rating, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [dayRatings.userId, dayRatings.date],
        set: { rating, updatedAt: now },
      })
  } catch (error) {
    logger.error({ error }, 'setDayRating failed')
    return { error: SAVE_FAILED }
  }
  revalidatePath('/reflections')
  revalidatePath('/calendar')
  return { data: { date, rating: rating as DayRating } }
}
