import { db } from '@/db'
import { eventSeries } from '@/db/schema'
import { SERIES_ROW_COLUMNS, type SeriesRow } from '@/server/row-columns'
import { and, eq } from 'drizzle-orm'

export type SeriesRowDb = SeriesRow

/**
 * All `event_series` rows owned by `userId` — tracked (habits) and untracked.
 * Caller-scoped (mirrors `profile.ts`'s viewer-parameter convention) rather
 * than internally deriving the user from `auth()`, since this read composes
 * into already-auth-checked parallel query batches (`/events`, `/calendar`,
 * the chat context).
 */
export async function getSeriesForUser(userId: string): Promise<SeriesRowDb[]> {
  return db.select(SERIES_ROW_COLUMNS).from(eventSeries).where(eq(eventSeries.userId, userId))
}

/**
 * The one series `id` names, when `userId` owns it; null otherwise. Caller-
 * scoped like `getSeriesForUser` (the caller has already resolved `userId`
 * from `auth()`): the Events page's `?edit=` deep link, whose series may sit
 * on another page of the table.
 */
export async function getSeriesByIdForUser(
  userId: string,
  id: string,
): Promise<SeriesRowDb | null> {
  const [row] = await db
    .select(SERIES_ROW_COLUMNS)
    .from(eventSeries)
    .where(and(eq(eventSeries.userId, userId), eq(eventSeries.id, id)))
    .limit(1)
  return row ?? null
}
