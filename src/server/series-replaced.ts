// Which sessions a later change to their series can replace, for the plan
// editor's line (cybond-specs#2). A plain server-only module, never
// 'use server': its condition sits in the session page's own read.
import { and, eq, exists, gt, isNotNull, or, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { noCheckIn } from '@/server/check-in-kept'
import { notLinked } from '@/server/google-import/skip-slots'

/**
 * True for an `events` row that a new time, days, length or end date in the
 * series' own form would remove, with any plan written on it by hand: the
 * DELETE's own condition in `editRule` (src/server/core/series.ts). The
 * calendar's "All in series" moves such a row where it is and keeps its plan.
 * A row that has started, is completed, checked in, linked to Google, or fixed
 * on its own stays; a fixed series' rows are fixed by it alone, so they go.
 * Change it with that DELETE; tests/integration/series-replaced.pg.test.ts
 * holds the two together.
 */
export function replacedBySeriesEdit(now: Date): SQL<boolean> {
  const fixedSeries = db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(and(eq(eventSeries.id, events.seriesId), eq(eventSeries.fixed, true)))
  // Null only where there is no start time to compare.
  return sql<boolean>`coalesce(${and(
    isNotNull(events.seriesId),
    eq(events.status, 'pending'),
    gt(events.startAt, now),
    or(eq(events.fixed, false), exists(fixedSeries)),
    noCheckIn(),
    notLinked(),
  )}, false)`
}
