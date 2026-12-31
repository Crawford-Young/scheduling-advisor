// Google Calendar import (cybond-specs#44): which of the person's own rows the
// import still writes, for the edit dialog's "a Google change replaces this"
// note (scheduling-advisor#444), the Google calendar colour of each of them
// (#674 part C), which rows Cy's context block leaves out (#429), and which
// series a merge refuses (cybond-specs#57). A plain server-only module, never
// 'use server' and never client-reachable: it takes the caller's `userId`. Only
// a boolean and a colour per row, and the merge's refusal sentence, leave the
// server, for the owner's own pages and phone app; `importedRowIds`' ids stay on it. Model:
// docs/agents/google-import.md.
import { and, eq, gt, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { eventSeries, events, googleEventLinks, googleImportCalendars } from '@/db/schema'
import type { ImportedColors, ImportedTargets } from '@/lib/google-import'
import { mergedImportRows } from '@/server/google-import/merge-links'

/** A child link's master (an override's series master, an instance's fallback master). */
const masterLinks = alias(googleEventLinks, 'master_links')

/** `userId`'s links by which the import still writes the series `named` picks. */
function activeSeriesLinks(userId: string, named: SQL): SQL | undefined {
  return and(
    eq(googleEventLinks.userId, userId),
    named,
    eq(googleEventLinks.kind, 'series'),
    eq(googleEventLinks.state, 'active'),
  )
}

/** Which of `seriesIds` Google's import still writes, as `isImportedSeries` tells of one. One read. */
export async function importedSeriesAmong(
  userId: string,
  seriesIds: readonly string[],
): Promise<ReadonlySet<string | null>> {
  if (seriesIds.length === 0) return new Set()
  const links = await db
    .select({ seriesId: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .where(activeSeriesLinks(userId, inArray(googleEventLinks.seriesId, [...seriesIds])))
  return new Set(links.map(({ seriesId }) => seriesId))
}

/**
 * Whether Google's import still writes this series (an `active` `series` link
 * names it, the test behind the dialog's `imported`): it writes its one rule
 * back on every sync, so the series takes no extra time a day
 * (cybond-specs#58). A released series is the person's own again.
 */
export async function isImportedSeries(userId: string, seriesId: string): Promise<boolean> {
  const [link] = await db
    .select({ seriesId: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .where(activeSeriesLinks(userId, eq(googleEventLinks.seriesId, seriesId)))
    .limit(1)
  return link !== undefined
}

/**
 * The events and series of `userId` that an import link points at. It returns
 * the person's own row ids, each series' `fixed` and one boolean per event
 * only: never a Google id, a calendar id or an etag. Each target is joined on
 * `id` AND `user_id`, so a link can never surface another person's row.
 *
 * Events: only pending ones that start strictly after `now`, the only ones the
 * sync rewrites (#452). One is followed (`eventIds`) when its link is `active`
 * and, for a child (an override or a fallback master's instance), its master's
 * link in the same calendar is live as the sync reads it (`applyChild`,
 * plan.ts): `active`, and a fallback master or a series master that still has
 * its series. Any other linked event is kept (`keptEventIds`, #450). A series
 * counts only through its `active` master link (`kind = 'series'`), not a
 * cancelled slot. One statement, by the unique key's `user_id` prefix.
 */
export async function importedTargets(userId: string, now: Date): Promise<ImportedTargets> {
  const rows = await db
    .select({
      eventId: events.id,
      followed: sql<boolean>`${and(
        eq(googleEventLinks.state, 'active'),
        or(isNull(googleEventLinks.recurringEventId), isNotNull(masterLinks.id)),
      )}`,
      seriesId: eventSeries.id,
      seriesFixed: eventSeries.fixed,
    })
    .from(googleEventLinks)
    .leftJoin(
      events,
      and(
        eq(events.id, googleEventLinks.eventId),
        eq(events.userId, googleEventLinks.userId),
        eq(events.status, 'pending'),
        gt(events.startAt, now),
      ),
    )
    .leftJoin(
      masterLinks,
      and(
        eq(masterLinks.userId, googleEventLinks.userId),
        eq(masterLinks.calendarId, googleEventLinks.calendarId),
        eq(masterLinks.googleEventId, googleEventLinks.recurringEventId),
        eq(masterLinks.state, 'active'),
        or(
          eq(masterLinks.kind, 'fallback'),
          and(eq(masterLinks.kind, 'series'), isNotNull(masterLinks.seriesId)),
        ),
      ),
    )
    .leftJoin(
      eventSeries,
      and(
        eq(eventSeries.id, googleEventLinks.seriesId),
        eq(eventSeries.userId, googleEventLinks.userId),
        eq(googleEventLinks.kind, 'series'),
        eq(googleEventLinks.state, 'active'),
      ),
    )
    .where(
      and(eq(googleEventLinks.userId, userId), or(isNotNull(events.id), isNotNull(eventSeries.id))),
    )
  const eventIds = new Set<string>()
  const keptEventIds = new Set<string>()
  const seriesIds = new Set<string>()
  const unfixedSeriesIds = new Set<string>()
  for (const row of rows) {
    if (row.eventId !== null) (row.followed ? eventIds : keptEventIds).add(row.eventId)
    if (row.seriesId !== null) {
      seriesIds.add(row.seriesId)
      if (row.seriesFixed === false) unfixedSeriesIds.add(row.seriesId)
    }
  }
  return { eventIds, keptEventIds, seriesIds, unfixedSeriesIds }
}

/**
 * Which of `seriesIds` a Google Calendar link names (cybond-specs#57): a link
 * to the series itself or to one of its events, of any kind or state, since
 * the import owns a linked series' rule and its rows. "Add to series" refuses such a
 * series. `userId`'s own links only, each event joined on `id` AND
 * `user_id`; it returns the asked series ids alone. One statement.
 */
export async function googleLinkedSeries(
  userId: string,
  seriesIds: readonly string[],
): Promise<Set<string>> {
  if (seriesIds.length === 0) return new Set()
  const rows = await db
    .select({ linkSeriesId: googleEventLinks.seriesId, eventSeriesId: events.seriesId })
    .from(googleEventLinks)
    .leftJoin(
      events,
      and(eq(events.id, googleEventLinks.eventId), eq(events.userId, googleEventLinks.userId)),
    )
    .where(
      and(
        eq(googleEventLinks.userId, userId),
        or(
          inArray(googleEventLinks.seriesId, [...seriesIds]),
          inArray(events.seriesId, [...seriesIds]),
        ),
      ),
    )
  const asked = new Set(seriesIds)
  const linked = new Set<string>()
  for (const { linkSeriesId, eventSeriesId } of rows) {
    for (const id of [linkSeriesId, eventSeriesId]) if (id !== null && asked.has(id)) linked.add(id)
  }
  return linked
}

/**
 * The Google calendar colour of each of `userId`'s own imported rows (#674
 * part C): an event with a link of its own, and a series through its master
 * link (`kind = 'series'`). Any link with a target counts, active or kept
 * (detached), so a kept imported event stays coloured; a suppressed link has no
 * target, so it colours nothing. The colour is the link's own calendar row's,
 * joined on `user_id` too, and only when it is set. It returns the person's own
 * row ids and the colour only, never a Google id, a calendar id or an etag;
 * each target is joined on `id` AND `user_id`. One statement.
 */
export async function importedColors(userId: string): Promise<ImportedColors> {
  const rows = await db
    .select({
      eventId: events.id,
      seriesId: eventSeries.id,
      // Never null here: the calendar join requires it.
      color: sql<string>`${googleImportCalendars.backgroundColor}`,
    })
    .from(googleEventLinks)
    .innerJoin(
      googleImportCalendars,
      and(
        eq(googleImportCalendars.userId, googleEventLinks.userId),
        eq(googleImportCalendars.calendarId, googleEventLinks.calendarId),
        isNotNull(googleImportCalendars.backgroundColor),
      ),
    )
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
      and(eq(googleEventLinks.userId, userId), or(isNotNull(events.id), isNotNull(eventSeries.id))),
    )
  const eventColors = new Map<string, string>()
  const seriesColors = new Map<string, string>()
  for (const { eventId, seriesId, color } of rows) {
    if (eventId !== null) eventColors.set(eventId, color)
    if (seriesId !== null) seriesColors.set(seriesId, color)
  }
  return { events: eventColors, series: seriesColors }
}

/** The person's own rows an import link points at: Cybond ids only. */
export interface ImportedRowIds {
  readonly events: ReadonlySet<string>
  readonly series: ReadonlySet<string>
}

/**
 * THE test of what came from Google (cybond-specs#90), as rows of `event_id`
 * and `series_id`: every event and series of `userId` that an import link of
 * any kind or state points at, and what counts through a standing merge
 * (`mergedImportRows`), whose links name its rows no more. Text that goes to Cy
 * unasked is chosen by this alone, through `importedRowIds`, `notImported` or
 * `seriesNotImported`: "no link names this row" is another question, the one
 * the import's own writes ask.
 */
function importedRows(userId: string): SQL {
  return sql`(select ${googleEventLinks.eventId} as event_id, ${googleEventLinks.seriesId} as series_id
    from ${googleEventLinks} where ${googleEventLinks.userId} = ${userId}
    union all
    select event_id, series_id from ${mergedImportRows(userId)} as merged)`
}

/** The condition of an `event_series` statement that leaves out the series of `importedRows`. */
export function seriesNotImported(userId: string): SQL {
  return sql`not exists (select 1 from ${importedRows(userId)} as imported
    where imported.series_id = ${eventSeries.id})`
}

/**
 * The condition of an `events` statement that leaves out the events of
 * `importedRows` and every occurrence of its series.
 */
export function notImported(userId: string): SQL {
  return sql`not exists (select 1 from ${importedRows(userId)} as imported
    where imported.event_id = ${events.id} or imported.series_id = ${events.seriesId})`
}

/**
 * The ids of `importedRows` (#429), so Cy's context block can leave them out.
 * Wider than `importedTargets` on purpose: a kept (detached), past, completed or
 * fixed row still holds Google's text, so no state, kind, status or time narrows
 * it. An occurrence usually has no link of its own; it is imported when its
 * series is. A row whose link is gone cannot be told from the person's own
 * (docs/agents/google-import.md, "Cy's context block"). One statement.
 */
export async function importedRowIds(userId: string): Promise<ImportedRowIds> {
  const rows = await db
    .select({
      eventId: sql<string | null>`imported.event_id`,
      seriesId: sql<string | null>`imported.series_id`,
    })
    .from(sql`${importedRows(userId)} as imported`)
  const eventIds = new Set<string>()
  const seriesIds = new Set<string>()
  for (const { eventId, seriesId } of rows) {
    if (eventId !== null) eventIds.add(eventId)
    if (seriesId !== null) seriesIds.add(seriesId)
  }
  return { events: eventIds, series: seriesIds }
}
