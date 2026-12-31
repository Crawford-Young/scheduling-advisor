import { revalidatePath } from 'next/cache'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { dayRatings } from '@/db/schema'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import {
  DAY_NOTE_BREAK,
  dayRatingDateError,
  MAX_DAY_NOTE_LENGTH,
  NOTE_SAVE_FAILED,
  RATING_SAVE_FAILED,
  setDayRatingSchema,
  type DayRating,
} from '@/lib/day-rating'

// The day-rating core (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable: the function takes
// the caller's `userId` as an argument, so it must only be called with an id
// already derived from a verified identity (`auth()` in the wrapper in
// src/server/actions/day-ratings.ts). The strict parse, the window rule and
// revalidation live here, so every caller shares one write path. A rating is
// the owner's alone: nothing here returns one to anyone but its caller. The
// optional day note rides the same write; the one write that returns it is a
// note save that names the note it started from (`noteFrom`), to its owner.
// tests/unit/server-core-boundary.test.ts enforces the boundary.

interface DayRatingSet {
  readonly data: {
    readonly date: string
    readonly rating: DayRating
    /** The note now stored: only for a write sent with `noteFrom`. */
    readonly note?: string | null
  }
}
interface Failure {
  readonly error: unknown
}
export type SetDayRatingResult = DayRatingSet | Failure

/**
 * A write sent with `expectedRating` found the day no longer holding that
 * rating, or no longer rated at all (#268): someone changed or cleared it
 * elsewhere, so this write, a note save from a tab that had not caught up,
 * was not applied.
 */
export const DAY_CHANGED_ERROR =
  'This day was changed somewhere else, so the note was not saved. Check the day and try again.'

/** The caller passed a `today` that is not a `YYYY-MM-DD` date: a server bug, never user input. */
export const INVALID_TODAY_ERROR = RATING_SAVE_FAILED

// Strict `YYYY-MM-DD`, the same rule the rated date passes.
const todaySchema = z.iso.date()

// Every character but those a JavaScript string counts as two.
const ONE_UNIT_CHARACTERS = '[^\u{10000}-\u{10ffff}]'

/** The stored note's length as `MAX_DAY_NOTE_LENGTH` counts it: Postgres counts an emoji once. */
function storedLength(): SQL {
  return sql`char_length(${dayRatings.note}) + char_length(regexp_replace(${dayRatings.note}, ${ONE_UNIT_CHARACTERS}::text, '', 'g'))`
}

/** Whether the stored note is `text`, or ends with it on a line of its own. */
function storedEndsWith(text: string): SQL {
  const line = `${DAY_NOTE_BREAK}${text}`
  return sql`right(${DAY_NOTE_BREAK}::text || ${dayRatings.note}, char_length(${line}::text)) = ${line}::text`
}

/**
 * The note a save made on its own leaves, judged on the row as the UPDATE holds
 * it, so two saves at once both stay. The note it started from (`start`), the
 * text its page sent before it (`sent`), or none, takes the text. Another note
 * is kept with the text on a new line after it: once, however often it is sent,
 * and in the place of `sent`. An emptied note never clears another note, and
 * where both have no room the stored note stays as it is.
 */
function mergedNote(text: string | null, start: string | null, sent: string | null): SQL {
  const stored = dayRatings.note
  const typed = text ?? ''
  const before = sent ?? ''
  const room = MAX_DAY_NOTE_LENGTH - typed.length
  return sql`case
    when coalesce(${stored}, '') in ('', ${start ?? ''}::text, ${before}::text) then ${text}::text
    when ${typed}::text = '' or ${storedEndsWith(typed)} then ${stored}
    when ${before}::text <> '' and ${storedEndsWith(before)} and ${storedLength()} <= ${room + before.length}::int
      then left(${stored}, char_length(${stored}) - char_length(${before}::text)) || ${typed}::text
    when ${storedLength()} <= ${room - DAY_NOTE_BREAK.length}::int
      then ${stored} || ${DAY_NOTE_BREAK}::text || ${typed}::text
    else ${stored} end`
}

/**
 * Sets (or changes) `userId`'s rating for a local date in the window, and with
 * it the day's note: no `note` field leaves a saved note untouched, null or
 * blank clears it, text replaces it. `today`
 * is the caller's local date (`YYYY-MM-DD`), worked out by the caller on the
 * server: the web action reads the `tz` cookie zone, and a path with no cookie
 * passes its own. It is never a value a client chose.
 *
 * With `expectedRating` the write is conditional (#268): it updates the day
 * only while it still holds that rating and never creates it, so a note save
 * from a stale tab cannot put back a rating changed elsewhere or re-create a
 * cleared day. A refused write returns `DAY_CHANGED_ERROR` and refreshes the
 * views, so the sending tab catches up.
 *
 * With `noteFrom` as well, the note is kept beside another one the day holds
 * (`mergedNote`), and the answer names the note now stored.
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
  const { date, rating, note, expectedRating, noteFrom, noteSent } = parsed.data
  const dateError = dayRatingDateError(date, today)
  if (dateError !== null) return { error: dateError }

  const now = new Date()
  const set = note === undefined ? { rating, updatedAt: now } : { rating, note, updatedAt: now }
  let answer: DayRatingSet['data'] = { date, rating: rating as DayRating }
  let applied = true
  try {
    if (expectedRating === undefined) {
      await db
        .insert(dayRatings)
        .values({ userId, date, rating, note: note ?? null, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: [dayRatings.userId, dayRatings.date], set })
    } else {
      // One statement, so no read-then-write race: the row matches only while
      // it still holds the rating the sending tab saw.
      const sameDay = and(
        eq(dayRatings.userId, userId),
        eq(dayRatings.date, date),
        eq(dayRatings.rating, expectedRating),
      )
      if (noteFrom === undefined) {
        // Only the date comes back.
        const updated = await db
          .update(dayRatings)
          .set(set)
          .where(sameDay)
          .returning({ date: dayRatings.date })
        applied = updated.length > 0
      } else {
        const [kept] = await db
          .update(dayRatings)
          .set({ ...set, note: mergedNote(note ?? null, noteFrom, noteSent ?? null) })
          .where(sameDay)
          .returning({ date: dayRatings.date, note: dayRatings.note })
        applied = kept !== undefined
        if (kept !== undefined) answer = { ...answer, note: kept.note }
      }
    }
  } catch (error) {
    // The name only: a driver error holds the statement and its bound values, a note included.
    logger.error({ userId, errorName: errorName(unwrapQueryError(error)) }, 'setDayRating failed')
    // A write that carried a note is a note save: the editor shows this as is.
    return { error: note === undefined ? RATING_SAVE_FAILED : NOTE_SAVE_FAILED }
  }
  revalidatePath('/check-in')
  revalidatePath('/calendar')
  if (!applied) return { error: DAY_CHANGED_ERROR }
  return { data: answer }
}
