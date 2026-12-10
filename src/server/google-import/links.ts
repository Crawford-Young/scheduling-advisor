// Google Calendar import (cybond-specs#44): which of the person's own rows the
// import still writes, for the edit dialog's "a Google change replaces this"
// note (scheduling-advisor#444). A plain server-only module, never 'use server'
// and never client-reachable: it takes the caller's `userId`, and only a
// boolean per row leaves the server. Model: docs/agents/google-import.md.
import { and, eq, isNotNull, or } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, events, googleEventLinks } from '@/db/schema'
import type { ImportedTargets } from '@/lib/google-import'

/**
 * The events and series of `userId` that an `active` link points at. It returns
 * the person's own row ids and each series' `fixed` only: never a Google id, a
 * calendar id or an etag. Each target is joined on `id` AND `user_id`, so a
 * link can never surface another person's row; a series counts only through
 * its master (`kind = 'series'`), not a cancelled slot. One statement, by the
 * unique key's `user_id` prefix.
 */
export async function importedTargets(userId: string): Promise<ImportedTargets> {
  const rows = await db
    .select({ eventId: events.id, seriesId: eventSeries.id, seriesFixed: eventSeries.fixed })
    .from(googleEventLinks)
    .leftJoin(
      events,
      and(eq(events.id, googleEventLinks.eventId), eq(events.userId, googleEventLinks.userId)),
    )
    .leftJoin(
      eventSeries,
      and(
        eq(eventSeries.id, googleEventLinks.seriesId),
        eq(eventSeries.userId, googleEventLinks.userId),
        eq(googleEventLinks.kind, 'series'),
      ),
    )
    .where(
      and(
        eq(googleEventLinks.userId, userId),
        eq(googleEventLinks.state, 'active'),
        or(isNotNull(events.id), isNotNull(eventSeries.id)),
      ),
    )
  const eventIds = new Set<string>()
  const seriesIds = new Set<string>()
  const unfixedSeriesIds = new Set<string>()
  for (const row of rows) {
    if (row.eventId !== null) eventIds.add(row.eventId)
    if (row.seriesId !== null) {
      seriesIds.add(row.seriesId)
      if (row.seriesFixed === false) unfixedSeriesIds.add(row.seriesId)
    }
  }
  return { eventIds, seriesIds, unfixedSeriesIds }
}
