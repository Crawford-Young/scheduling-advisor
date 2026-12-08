import { and, asc, eq, gte, isNotNull, lte } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { dayRatings, users } from '@/db/schema'
import { reportMessage } from '@/lib/report-error'
import { localDateKey } from '@/lib/check-in-prompt'
import {
  HEATMAP_DAYS,
  RATING_EDIT_DAYS_BACK,
  isDayRating,
  shiftDate,
  type DayRating,
} from '@/lib/day-rating'
import { getViewerTimeZone } from '@/server/viewer-zone'

// Plain module, not `'use server'`: called from server components only, never
// client-reachable. OWNER-ONLY (cybond-specs#34): identity comes from `auth()`
// and every read binds the session user; no function here takes a user id, so
// no friend or profile path can reach another person's ratings or birth year.
// The day note is read for its owner alone: here by `getYourDays` (the days the
// rating sheet can open) and `getDayNote` (one day), and on demand by the
// `readDayNote` action. It never goes to Cy or to another person
// (tests/unit/day-ratings-privacy.test.ts pins that), and notes are read in
// their own selects so the rating lists never carry one.

export interface DayRatingEntry {
  /** The local date, `YYYY-MM-DD`. */
  readonly date: string
  readonly rating: DayRating
}

export interface YourDays {
  /** The viewer's local date (the `tz` cookie zone). */
  readonly today: string
  /** The first local date of the year heatmap (`HEATMAP_DAYS` back, today included). */
  readonly from: string
  /** Ratings from `from` to `today`, oldest first. */
  readonly ratings: readonly DayRatingEntry[]
  /**
   * The owner's day notes by local date, only for the days the rating sheet can
   * open (`RATING_EDIT_DAYS_BACK` back to today).
   */
  readonly notes: Readonly<Record<string, string>>
  readonly birthYear: number | null
  /** The local date of sign-up: days before it are not drawn, so never read as missed. */
  readonly joined: string | null
}

interface StoredRatingRow {
  readonly date: string
  readonly rating: number
}

// The CHECK keeps rows in 1-5; a row that is not still never reaches the UI.
function toEntries(rows: readonly StoredRatingRow[]): DayRatingEntry[] {
  return rows.flatMap((row) => {
    if (isDayRating(row.rating)) return [{ date: row.date, rating: row.rating }]
    reportMessage(`Invalid day rating on ${row.date}`)
    return []
  })
}

async function sessionUserId(): Promise<string | null> {
  const session = await auth()
  return session?.user?.id ?? null
}

/**
 * The session user's year of days: their ratings for the last `HEATMAP_DAYS`
 * local days and their birth year. Null when signed out.
 */
export async function getYourDays(): Promise<YourDays | null> {
  const userId = await sessionUserId()
  if (userId === null) return null

  const zone = await getViewerTimeZone()
  const today = localDateKey(new Date(), zone)
  const from = shiftDate(today, -(HEATMAP_DAYS - 1))
  const [rows, noteRows, userRows] = await Promise.all([
    db
      .select({ date: dayRatings.date, rating: dayRatings.rating })
      .from(dayRatings)
      .where(
        and(eq(dayRatings.userId, userId), gte(dayRatings.date, from), lte(dayRatings.date, today)),
      )
      .orderBy(asc(dayRatings.date)),
    db
      .select({ date: dayRatings.date, note: dayRatings.note })
      .from(dayRatings)
      .where(
        and(
          eq(dayRatings.userId, userId),
          gte(dayRatings.date, shiftDate(today, -RATING_EDIT_DAYS_BACK)),
          lte(dayRatings.date, today),
          isNotNull(dayRatings.note),
        ),
      ),
    db
      .select({ birthYear: users.birthYear, createdAt: users.createdAt })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
  ])
  const user = userRows[0]

  return {
    today,
    from,
    ratings: toEntries(rows),
    notes: Object.fromEntries(
      noteRows.flatMap((row) => (row.note === null ? [] : [[row.date, row.note]])),
    ),
    birthYear: user?.birthYear ?? null,
    joined: user === undefined ? null : localDateKey(user.createdAt, zone),
  }
}

/**
 * The session user's private note for one local date (`YYYY-MM-DD`), for the
 * calendar's evening card. Null when signed out, unrated or without a note.
 */
export async function getDayNote(date: string): Promise<string | null> {
  const userId = await sessionUserId()
  if (userId === null) return null

  const rows = await db
    .select({ note: dayRatings.note })
    .from(dayRatings)
    .where(and(eq(dayRatings.userId, userId), eq(dayRatings.date, date)))
  return rows[0]?.note ?? null
}

/**
 * Every rating the session user has, oldest first, for the life-in-weeks grid.
 * Null when signed out.
 */
export async function getAllDayRatings(): Promise<readonly DayRatingEntry[] | null> {
  const userId = await sessionUserId()
  if (userId === null) return null

  const rows = await db
    .select({ date: dayRatings.date, rating: dayRatings.rating })
    .from(dayRatings)
    .where(eq(dayRatings.userId, userId))
    .orderBy(asc(dayRatings.date))
  return toEntries(rows)
}
