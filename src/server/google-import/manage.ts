// Disconnect (keep or remove) and Restore for the Google import (cybond-specs#44,
// docs/agents/google-import.md). Plain server-only, never 'use server' and never
// client-reachable: each takes the caller's `userId` and scopes every statement
// by it; the 'use server' actions pass `auth()`'s id. Each is ONE `db.batch`
// (one Neon transaction), so a failure applies nothing.
import { and, eq, gt, gte, inArray, isNull, ne, notExists, or, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars } from '@/db/schema'
import type { ImportDisconnectMode } from '@/lib/google-import'

/** The link states that still hold their target: the ones "remove" may follow. */
const HELD_STATES = ['active', 'detached'] as const
/**
 * The etag Restore stores on a fallback master's link. Google's etags are
 * quoted (and a missing one reads ''), so no listed master matches it: the next
 * run re-expands every one, and a restored instance returns on that first run.
 */
export const RESTORED_ETAG = 'restored'
/** The kinds whose target is an event row. */
const EVENT_KINDS = ['event', 'override', 'instance'] as const
/** A series master's links that "remove" frees with it: the master and its skipped slots. */
const SERIES_MASTER_KINDS = ['series', 'cancelled'] as const

function userLinks(userId: string): SQL {
  return eq(googleEventLinks.userId, userId)
}

/** The statements both answers share: stop the sync, detach, and let a reselect expand afresh. */
function detachAll(userId: string, now: Date): BatchItem<'pg'>[] {
  return [
    db
      .update(googleEventLinks)
      .set({ state: 'detached', updatedAt: now })
      .where(and(userLinks(userId), eq(googleEventLinks.state, 'active'))),
    db
      .update(googleEventLinks)
      .set({ expandedThrough: null, updatedAt: now })
      .where(and(userLinks(userId), eq(googleEventLinks.kind, 'fallback'))),
  ]
}

/**
 * The rows "remove" deletes, exactly the ones the sync itself may delete:
 * pending, unfixed and strictly after `now`, reached through a held link (its
 * own event, or an occurrence of its series), and never a fixed series' row.
 */
function deleteRemovableRows(userId: string, now: Date): BatchItem<'pg'> {
  const heldLinks = and(userLinks(userId), inArray(googleEventLinks.state, HELD_STATES))
  return db.delete(events).where(
    and(
      eq(events.userId, userId),
      eq(events.status, 'pending'),
      eq(events.fixed, false),
      gt(events.startAt, now),
      or(
        inArray(
          events.id,
          db.select({ id: googleEventLinks.eventId }).from(googleEventLinks).where(heldLinks),
        ),
        inArray(
          events.seriesId,
          db
            .select({ id: googleEventLinks.seriesId })
            .from(googleEventLinks)
            .where(and(heldLinks, eq(googleEventLinks.kind, 'series'))),
        ),
      ),
      notExists(
        db
          .select({ id: eventSeries.id })
          .from(eventSeries)
          .where(
            and(
              eq(eventSeries.id, events.seriesId),
              eq(eventSeries.userId, events.userId),
              eq(eventSeries.fixed, true),
            ),
          ),
      ),
    ),
  )
}

/**
 * Deletes the master links "remove" frees, so a reselect's full list imports
 * those masters as new: every held `fallback` master (its instances' kept rows
 * keep their own detached links, so the re-expansion skips them), and the
 * `series` and `cancelled` links of each series this batch has just ended
 * (unfixed, `until = now`). A series keeps its links, detached, while an
 * upcoming row of it stands with no link of its own (a fixed or completed
 * occurrence): generation reads only the new series' rows, so a new series
 * would put a second row beside it. A kept override is linked, and its slot
 * stays skipped through its detached link. Suppressed links are never touched.
 */
function freeMasters(userId: string, now: Date): BatchItem<'pg'> {
  const keptLink = alias(googleEventLinks, 'kept_link')
  const endedHere = db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(
      and(
        eq(eventSeries.userId, userId),
        eq(eventSeries.fixed, false),
        eq(eventSeries.until, now),
        notExists(
          db
            .select({ id: events.id })
            .from(events)
            .where(
              and(
                eq(events.userId, eventSeries.userId),
                eq(events.seriesId, eventSeries.id),
                gte(events.startAt, now),
                notExists(
                  db
                    .select({ id: keptLink.id })
                    .from(keptLink)
                    .where(
                      and(eq(keptLink.userId, events.userId), eq(keptLink.eventId, events.id)),
                    ),
                ),
              ),
            ),
        ),
      ),
    )
  return db
    .delete(googleEventLinks)
    .where(
      and(
        and(userLinks(userId), inArray(googleEventLinks.state, HELD_STATES)),
        or(
          eq(googleEventLinks.kind, 'fallback'),
          and(
            inArray(googleEventLinks.kind, SERIES_MASTER_KINDS),
            inArray(googleEventLinks.seriesId, endedHere),
          ),
        ),
      ),
    )
}

/**
 * "remove" past the shared statements. Order matters: a link that had already
 * lost its target (the person deleted its row in Cybond) is marked `suppressed`
 * first, so the link delete after the row delete finds only the links whose
 * rows this batch deleted. Suppressions stay: a reselect never brings back what
 * the person deleted or what the first sync matched to their own event. The
 * masters are freed last, once their series are ended and their rows deleted.
 */
function removeRows(userId: string, now: Date): BatchItem<'pg'>[] {
  const heldLinks = and(userLinks(userId), inArray(googleEventLinks.state, HELD_STATES))
  return [
    db
      .update(googleEventLinks)
      .set({ state: 'suppressed', updatedAt: now })
      .where(
        and(
          heldLinks,
          ne(googleEventLinks.kind, 'fallback'),
          isNull(googleEventLinks.eventId),
          isNull(googleEventLinks.seriesId),
        ),
      ),
    deleteRemovableRows(userId, now),
    db
      .delete(googleEventLinks)
      .where(
        and(
          heldLinks,
          inArray(googleEventLinks.kind, EVENT_KINDS),
          isNull(googleEventLinks.eventId),
        ),
      ),
    // Ended as the sync ends a series Google deleted; an already ended one is left alone.
    db
      .update(eventSeries)
      .set({ until: now, updatedAt: now })
      .where(
        and(
          eq(eventSeries.userId, userId),
          eq(eventSeries.fixed, false),
          or(isNull(eventSeries.until), gt(eventSeries.until, now)),
          inArray(
            eventSeries.id,
            db
              .select({ id: googleEventLinks.seriesId })
              .from(googleEventLinks)
              .where(and(heldLinks, eq(googleEventLinks.kind, 'series'))),
          ),
        ),
      ),
    freeMasters(userId, now),
  ]
}

/**
 * Stops `userId`'s import on disconnect. Both answers deselect every calendar
 * (an in-flight sync's guard then rolls its batch back), clear its sync token,
 * detach the active links and reset each fallback master's `expanded_through`.
 * `remove` first deletes the imported rows the sync could delete and their
 * links, and the master links of the fallback masters and of the series it
 * ends, so a reselect imports them again; fixed, past and completed rows stay,
 * their links detached.
 */
export async function disconnectImport(
  userId: string,
  mode: ImportDisconnectMode,
  now: Date,
): Promise<void> {
  const deselect = db
    .update(googleImportCalendars)
    .set({ selected: false, syncToken: null, updatedAt: now })
    .where(eq(googleImportCalendars.userId, userId))
  const removal = mode === 'remove' ? removeRows(userId, now) : []
  await db.batch([deselect, ...removal, ...detachAll(userId, now)])
}

/**
 * Restore for one calendar: clears its suppressions (the links in `suppressed`
 * and the non-fallback links with no target the sync has not marked yet),
 * resets its fallback masters' `expanded_through` and etag (`RESTORED_ETAG`)
 * and clears its token, so the next run is a full list that imports those
 * items again. It also frees the lease: an in-flight sync's guard then matches
 * no row and its batch rolls back (lost-lease), never storing its token over
 * Restore's.
 */
export async function restoreImport(userId: string, calendarId: string, now: Date): Promise<void> {
  const own = and(userLinks(userId), eq(googleEventLinks.calendarId, calendarId))
  await db.batch([
    db
      .delete(googleEventLinks)
      .where(
        and(
          own,
          or(
            eq(googleEventLinks.state, 'suppressed'),
            and(
              ne(googleEventLinks.kind, 'fallback'),
              isNull(googleEventLinks.eventId),
              isNull(googleEventLinks.seriesId),
            ),
          ),
        ),
      ),
    db
      .update(googleEventLinks)
      .set({ etag: RESTORED_ETAG, expandedThrough: null, updatedAt: now })
      .where(and(own, eq(googleEventLinks.kind, 'fallback'))),
    db
      .update(googleImportCalendars)
      .set({ syncToken: null, syncLockedUntil: null, updatedAt: now })
      .where(
        and(
          eq(googleImportCalendars.userId, userId),
          eq(googleImportCalendars.calendarId, calendarId),
        ),
      ),
  ])
}
