'use server'
import { BIRTH_YEAR_SAVE_FAILED } from '@/lib/refusals'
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
  readDayNoteSchema,
  RATING_CLEAR_FAILED,
} from '@/lib/day-rating'
import { setDayRatingFor, type SetDayRatingResult } from '@/server/core/day-ratings'
import { getViewerTimeZone } from '@/server/viewer-zone'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; the client supplies a date, a
// rating, an optional note, an optional expectedRating and, with both of those,
// an optional noteFrom and noteSent (setDayRating), a date alone
// (clearDayRating, readDayNote) or a birth year, each parsed by its schema;
// every read and write binds the session user, and the upsert key and the
// expectedRating conditional update both include user_id, so a caller can never
// read, write or clear anyone else's rating or note. expectedRating only narrows
// the caller's own write (refused unless the caller's own day still holds that
// rating, and never creating a row). noteFrom and noteSent, the notes a save
// made on its own started from and sent before, are only compared with the
// caller's own stored note, to keep it beside the new text; neither is stored.
// No export takes a userId; setDayRating's write lives in the userId-parameter
// core (src/server/core/day-ratings.ts, docs/agents/mcp-core.md), which is
// handed the session user and the viewer's today. "Today" is the server's clock
// in the viewer's zone (the `tz` cookie), so a client cannot rate a future day
// or one past the window.
// Two exports return a note, each the caller's own for one date: readDayNote,
// the one read here, and setDayRating, only for a write sent with noteFrom (the
// note now stored, from the same UPDATE). No log line carries
// the date or a note.

interface Failure {
  readonly error: unknown
}
interface DayRatingCleared {
  readonly data: { readonly date: string }
}
interface DayNoteRead {
  readonly data: { readonly note: string | null }
}
interface BirthYearSet {
  readonly data: { readonly birthYear: number | null }
}
type ClearDayRatingResult = DayRatingCleared | Failure
type ReadDayNoteResult = DayNoteRead | Failure
type SetBirthYearResult = BirthYearSet | Failure
interface SignedIn {
  readonly userId: string
}

const UNAUTHORIZED = { error: 'Unauthorized' } as const
const RATE_LIMITED = { error: 'Too many requests' } as const

/** The session user's id when signed in and under the limit, else the refusal. */
async function signedInUser(): Promise<SignedIn | Failure> {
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
  revalidatePath('/check-in')
  revalidatePath('/calendar')
}

/**
 * Sets (or changes) the caller's rating for a local date in the window. A thin
 * wrapper (cybond-specs#37): identity from auth(), today from the `tz` cookie
 * zone, then the shared core (src/server/core/day-ratings.ts).
 */
export async function setDayRating(input: unknown): Promise<SetDayRatingResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  return setDayRatingFor(caller.userId, input, await viewerToday())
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
    return { error: RATING_CLEAR_FAILED }
  }
  revalidateRatingViews()
  return { data: { date } }
}

/**
 * The caller's private note for one of their own days, for the read-only sheet
 * of a day past the edit window. Only the note column is read, bound to the
 * session user; an unrated day or one without a note reads as null.
 */
export async function readDayNote(input: unknown): Promise<ReadDayNoteResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = readDayNoteSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  try {
    const rows = await db
      .select({ note: dayRatings.note })
      .from(dayRatings)
      .where(and(eq(dayRatings.userId, caller.userId), eq(dayRatings.date, parsed.data.date)))
    return { data: { note: rows[0]?.note ?? null } }
  } catch (error) {
    logger.error({ error }, 'readDayNote failed')
    return { error: 'Failed to load note' }
  }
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
    return { error: BIRTH_YEAR_SAVE_FAILED }
  }
  revalidatePath('/check-in')
  revalidatePath('/settings')
  return { data: { birthYear } }
}
