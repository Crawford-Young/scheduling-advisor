// Google Calendar import (cybond-specs#44): the slots an imported series must
// never generate into. A plain server-only module, never 'use server' and never
// client-reachable: it takes the caller's `userId`. Model: docs/agents/google-import.md.
import { and, eq, inArray, isNotNull, notExists, type SQL } from 'drizzle-orm'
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
 * The condition of an `events` statement that leaves out every row a link
 * points at, whatever the link's kind, state or calendar: an imported event
 * (in a series, an `override`'s kept occurrence) is the import's to remove,
 * never a bulk rebuild's. The sync's own series clear carries the same
 * condition; a rule edit in Cybond (`editRule`, src/server/core/series.ts)
 * takes it from here (#416), since only this directory may name the table.
 */
export function notLinked(): SQL {
  return notExists(
    db
      .select({ id: googleEventLinks.id })
      .from(googleEventLinks)
      .where(eq(googleEventLinks.eventId, events.id)),
  )
}
