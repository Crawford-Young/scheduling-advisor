// Google Calendar import (cybond-specs#44): the slots an imported series must
// never generate into. A plain server-only module, never 'use server' and never
// client-reachable: it takes the caller's `userId`. Model: docs/agents/google-import.md.
import { and, eq, exists, gt, inArray, isNotNull, notExists, type SQL } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { events, googleEventLinks } from '@/db/schema'

/** One master link joined to one of its `override` or `cancelled` children (or none). */
export interface SkipSlotRow {
  readonly seriesId: string | null
  readonly exdates: unknown
  readonly originalStartAt: Date | null
}

/** Folds the joined rows into each series' skipped slot instants (epoch ms). */
export function foldSkipSlots(rows: readonly SkipSlotRow[]): Map<string, Set<number>> {
  const slots = new Map<string, Set<number>>()
  for (const row of rows) {
    if (row.seriesId === null) continue
    const set = slots.get(row.seriesId) ?? new Set<number>()
    slots.set(row.seriesId, set)
    for (const exdate of Array.isArray(row.exdates) ? row.exdates : []) {
      const ms = typeof exdate === 'string' ? Date.parse(exdate) : Number.NaN
      if (!Number.isNaN(ms)) set.add(ms)
    }
    if (row.originalStartAt !== null) set.add(row.originalStartAt.getTime())
  }
  return slots
}

/**
 * Every imported series of `userId` with the slots Google does not hold: the
 * master's EXDATEs, and the original slots of its cancelled and overridden
 * instances (an override's event stands in for its slot). One query for the
 * whole sweep, keyed by series id; a series with no master link is absent.
 */
export async function importedSkipSlots(userId: string): Promise<Map<string, Set<number>>> {
  const child = alias(googleEventLinks, 'child')
  const rows = await db
    .select({
      seriesId: googleEventLinks.seriesId,
      exdates: googleEventLinks.exdates,
      originalStartAt: child.originalStartAt,
    })
    .from(googleEventLinks)
    .leftJoin(
      child,
      and(
        eq(child.userId, googleEventLinks.userId),
        eq(child.calendarId, googleEventLinks.calendarId),
        eq(child.recurringEventId, googleEventLinks.googleEventId),
        inArray(child.kind, ['override', 'cancelled']),
      ),
    )
    .where(
      and(
        eq(googleEventLinks.userId, userId),
        eq(googleEventLinks.kind, 'series'),
        isNotNull(googleEventLinks.seriesId),
      ),
    )
  return foldSkipSlots(rows)
}

/**
 * A link to the row of the `events` statement it sits in, whatever the link's
 * kind, state or calendar: the subquery of an EXISTS or NOT EXISTS. It names
 * the row's own user too, as `freeMasters` does (manage.ts): a link and its
 * event always share one, so this narrows nothing and holds if that ever fails.
 */
function linkToEvent() {
  return db
    .select({ id: googleEventLinks.id })
    .from(googleEventLinks)
    .where(and(eq(googleEventLinks.userId, events.userId), eq(googleEventLinks.eventId, events.id)))
}

/**
 * The condition of an `events` statement that leaves out every row a link
 * points at: an imported event (in a series, an `override`'s kept occurrence)
 * is the import's to remove, never a bulk rebuild's. The sync's own series
 * clear has the same rule; a rule edit in Cybond (`editRule`,
 * src/server/core/series.ts) takes it from here (#416), since only this
 * directory may name the table.
 */
export function notLinked(): SQL {
  return notExists(linkToEvent())
}

/**
 * Where the rows `notLinked()` keeps out of a rule edit's DELETE stand: the
 * start instants (epoch ms) of `seriesId`'s pending events after `after` that
 * a link points at, `userId`'s only. The edit's plan reads those rows as
 * removed, so it is told their instants and puts no new occurrence on one
 * (`replacing.keptStartAtMs`, src/server/generation.ts).
 */
export async function linkedStartsAfter(
  userId: string,
  seriesId: string,
  after: Date,
): Promise<Set<number>> {
  const rows = await db
    .select({ startAt: events.startAt })
    .from(events)
    .where(
      and(
        eq(events.userId, userId),
        eq(events.seriesId, seriesId),
        eq(events.status, 'pending'),
        gt(events.startAt, after),
        exists(linkToEvent()),
      ),
    )
  const starts = new Set<number>()
  for (const row of rows) {
    if (row.startAt !== null) starts.add(row.startAt.getTime())
  }
  return starts
}
