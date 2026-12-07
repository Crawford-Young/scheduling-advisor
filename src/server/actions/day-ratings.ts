'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { dayRatings, users } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { localDateKey } from '@/lib/check-in-prompt'
import {
  birthYearSchema,
  clearDayRatingSchema,
  dayRatingDateError,
  setDayRatingSchema,
  type DayRating,
} from '@/lib/day-rating'
import { getViewerTimeZone } from '@/server/viewer-zone'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; the client supplies a date and a
// rating (or a birth year), every write binds the session user, and the upsert
// key includes user_id, so a caller can never read, write or clear anyone
// else's rating. "Today" is the server's clock in the viewer's zone (the `tz`
// cookie), so a client cannot rate a future day or one past the window.

type Failure = { error: unknown }
type SetDayRatingResult = { data: { date: string; rating: DayRating } } | Failure
type ClearDayRatingResult = { data: { date: string } } | Failure
type SetBirthYearResult = { data: { birthYear: number | null } } | Failure

const UNAUTHORIZED = { error: 'Unauthorized' } as const
const RATE_LIMITED = { error: 'Too many requests' } as const

/** The session user's id when signed in and under the limit, else the refusal. */
async function signedInUser(): Promise<{ userId: string } | Failure> {
  const session = await auth()
  if (!session?.user?.id) return UNAUTHORIZED
  // Fails open: rating your own day costs no AI.
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return RATE_LIMITED
  return { userId: session.user.id }
}

async function viewerToday(): Promise<string> {
  return localDateKey(new Date(), await getViewerTimeZone())
}

function revalidateRatingViews(): void {
  revalidatePath('/reflections')
  revalidatePath('/calendar')
}

/** Sets (or changes) the caller's rating for a local date in the window. */
export async function setDayRating(input: unknown): Promise<SetDayRatingResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = setDayRatingSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { date, rating } = parsed.data
  const dateError = dayRatingDateError(date, await viewerToday())
  if (dateError !== null) return { error: dateError }

  const now = new Date()
  try {
    await db
      .insert(dayRatings)
      .values({ userId: caller.userId, date, rating, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({
        target: [dayRatings.userId, dayRatings.date],
        set: { rating, updatedAt: now },
      })
  } catch (error) {
    logger.error({ error }, 'setDayRating failed')
    return { error: 'Failed to save rating' }
  }
  revalidateRatingViews()
  return { data: { date, rating: rating as DayRating } }
}

/** Removes the caller's rating for a local date in the window (none is fine). */
export async function clearDayRating(input: unknown): Promise<ClearDayRatingResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = clearDayRatingSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { date } = parsed.data
  const dateError = dayRatingDateError(date, await viewerToday())
  if (dateError !== null) return { error: dateError }

  try {
    await db
      .delete(dayRatings)
      .where(and(eq(dayRatings.userId, caller.userId), eq(dayRatings.date, date)))
  } catch (error) {
    logger.error({ error }, 'clearDayRating failed')
    return { error: 'Failed to clear rating' }
  }
  revalidateRatingViews()
  return { data: { date } }
}

/** Sets the caller's optional, private birth year; null clears it. */
export async function setBirthYear(input: unknown): Promise<SetBirthYearResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = birthYearSchema(new Date()).safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const birthYear = parsed.data

  try {
    await db.update(users).set({ birthYear }).where(eq(users.id, caller.userId))
  } catch (error) {
    logger.error({ error }, 'setBirthYear failed')
    return { error: 'Failed to save birth year' }
  }
  revalidatePath('/reflections')
  revalidatePath('/settings')
  return { data: { birthYear } }
}
