// The picker (refresh the calendar list, select, deselect), disconnect (keep or
// remove) and Restore for the Google import (cybond-specs#44,
// docs/agents/google-import.md). Plain server-only, never 'use server' and never
// client-reachable: each takes the caller's `userId` and scopes every statement
// by it; the 'use server' actions pass `auth()`'s id. Each multi-statement
// write is ONE `db.batch` (one Neon transaction), so a failure applies nothing.
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  notExists,
  or,
  sql,
  type SQL,
} from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { alias } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars } from '@/db/schema'
import {
  DESELECTED_ETAG,
  GOOGLE_CALENDAR_ACCESS_ROLES,
  MAX_CALENDAR_ID_LENGTH,
  googleCalendarColor,
  type GoogleCalendarAccessRole,
  type ImportCalendarView,
  type ImportDisconnectMode,
} from '@/lib/google-import'
import { hasCheckIn, noCheckIn } from '@/server/check-in-kept'
import { restoreDeletedDays } from '@/server/generation'
import { isMergedLink, ownDaysOnly, standingSources } from '@/server/google-import/merge-links'
import { notLinked } from '@/server/google-import/skip-slots'
import { deselectAll, detachAll, markImported } from '@/server/google-import/stop'
import { lockPerson } from '@/server/person-lock'
import { SERIES_STAMP } from '@/server/series-stamp'
import {
  listGoogleCalendars,
  type GoogleCalendarListEntry,
} from '@/server/services/impl/google-calendar-read'

/** The link states that still hold their target: the ones "remove" may follow. */
const HELD_STATES = ['active', 'detached'] as const

/** A link that still holds its item for the import; one a merge took off it does not (cybond-specs#90). */
function heldLink(): SQL {
  return and(inArray(googleEventLinks.state, HELD_STATES), not(isMergedLink()))!
}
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

/** The stored name of a calendar Google lists with none. */
const UNTITLED_CALENDAR = 'Untitled calendar'
/** The roles a pre-selected primary may have: never a subscribed or read-only one. */
const PRESELECT_ROLES: readonly GoogleCalendarAccessRole[] = ['owner', 'writer']
const PRIMARY_ALIAS = 'primary'

function userLinks(userId: string, calendarId?: string): SQL {
  const own = eq(googleEventLinks.userId, userId)
  return calendarId === undefined ? own : and(own, eq(googleEventLinks.calendarId, calendarId))!
}

function isAccessRole(value: unknown): value is GoogleCalendarAccessRole {
  return (GOOGLE_CALENDAR_ACCESS_ROLES as readonly unknown[]).includes(value)
}

type CalendarRow = typeof googleImportCalendars.$inferInsert

/** What a refresh stored: how many calendars, and the ones it newly pre-selected. */
export interface RefreshedCalendars {
  readonly calendars: number
  readonly newlySelected: readonly string[]
}

/** One listed calendar as a state row, or null when it cannot be stored. */
function calendarRow(userId: string, entry: GoogleCalendarListEntry): CalendarRow | null {
  const calendarId = entry.id
  if (!calendarId || calendarId === PRIMARY_ALIAS || calendarId.length > MAX_CALENDAR_ID_LENGTH) {
    return null
  }
  if (!isAccessRole(entry.accessRole)) return null
  const isPrimary = entry.primary === true
  return {
    userId,
    calendarId,
    summary: entry.summaryOverride || entry.summary || UNTITLED_CALENDAR,
    timeZone: entry.timeZone ?? null,
    accessRole: entry.accessRole,
    isPrimary,
    backgroundColor: googleCalendarColor(entry.backgroundColor),
    // Only on insert: the conflict update below never touches `selected`.
    selected: isPrimary && PRESELECT_ROLES.includes(entry.accessRole),
  }
}

/**
 * Refreshes `userId`'s calendar list from Google (`calendarList`) into the state
 * rows: a new calendar is added unselected, except an owned or writable primary
 * (the default is primary only); a known one gets its name, zone, role,
 * primary flag and colour updated and keeps the person's choice. A calendar Google no
 * longer lists keeps its row (its links and kept rows with it). Returns how
 * many calendars were stored and the ones this refresh inserted pre-selected,
 * whose first sync the caller starts at once.
 */
export async function refreshImportCalendars(
  userId: string,
  now: Date,
): Promise<RefreshedCalendars> {
  const listed = await listGoogleCalendars(userId)
  const rows = new Map<string, CalendarRow>()
  for (const entry of listed) {
    const row = calendarRow(userId, entry)
    if (row && !rows.has(row.calendarId)) rows.set(row.calendarId, row)
  }
  if (rows.size === 0) return { calendars: 0, newlySelected: [] }
  // The person's lock first (#1153): the upsert locks stored rows before a new
  // row's foreign key reads the person's, the reverse of the account's deletion.
  const upsert = db
    .insert(googleImportCalendars)
    .values([...rows.values()])
    .onConflictDoUpdate({
      target: [googleImportCalendars.userId, googleImportCalendars.calendarId],
      set: {
        summary: sql.raw('excluded.summary'),
        timeZone: sql.raw('excluded.time_zone'),
        accessRole: sql.raw('excluded.access_role'),
        isPrimary: sql.raw('excluded.is_primary'),
        backgroundColor: sql.raw('excluded.background_color'),
        updatedAt: now,
      },
    })
    // Postgres' xmax is 0 on a row this statement inserted, and set on one the
    // conflict updated: only an inserted, pre-selected row is newly selected.
    .returning({
      calendarId: googleImportCalendars.calendarId,
      selected: googleImportCalendars.selected,
      inserted: sql<boolean>`xmax = 0`,
    })
  const [, stored] = await db.batch([lockPerson(userId), upsert])
  return {
    calendars: rows.size,
    newlySelected: stored.filter((row) => row.inserted && row.selected).map((r) => r.calendarId),
  }
}

/**
 * Selects or deselects one of `userId`'s calendars. Select flips `selected`
 * (never on a free/busy calendar, whose events cannot be listed) and, in the
 * same batch, re-owns the links its deselect released that no other calendar
 * has moved yet (#377): their `released_at` is cleared, and they stay
 * `detached` with `DESELECTED_ETAG`, so they own their meeting again. Every
 * other link stays as it is: a suppressed link keeps blocking, so nothing the
 * person deleted or the first sync matched comes back, and a detached link
 * stays detached, so a kept row stays a plain Cybond row and is never imported
 * twice; a meeting another calendar moved stays there.
 *
 * Deselect is disconnect's "keep" for one calendar, one batch: it deselects it,
 * clears its token, releases its live links (`releaseLinks`), detaches the
 * rest of its active links and resets its fallback masters' expansion. It
 * also frees the lease, as Restore does, so an in-flight sync's guard matches
 * no row and rolls back (lost-lease) even after a re-select: it never stores a
 * stale token or stale updates. Its series are marked as imported first
 * (`markImported`).
 */
export async function setImportCalendarSelected(
  userId: string,
  calendarId: string,
  selected: boolean,
  now: Date,
): Promise<void> {
  const own = and(
    eq(googleImportCalendars.userId, userId),
    eq(googleImportCalendars.calendarId, calendarId),
  )
  if (selected) {
    await db.batch([
      lockPerson(userId),
      db
        .update(googleImportCalendars)
        .set({ selected: true, updatedAt: now })
        .where(and(own, ne(googleImportCalendars.accessRole, 'freeBusyReader'))),
      // Not `updated_at`: the link's stamp says when the sync last wrote it (#733).
      db
        .update(googleEventLinks)
        .set({ releasedAt: null })
        .where(
          and(
            userLinks(userId, calendarId),
            eq(googleEventLinks.state, 'detached'),
            eq(googleEventLinks.etag, DESELECTED_ETAG),
            isNotNull(googleEventLinks.releasedAt),
            exists(
              db
                .select({ one: sql`1` })
                .from(googleImportCalendars)
                .where(and(own, eq(googleImportCalendars.selected, true))),
            ),
          ),
        ),
    ])
    return
  }
  await db.batch([
    lockPerson(userId),
    markImported(userId, { calendarId }),
    db
      .update(googleImportCalendars)
      .set({ selected: false, syncToken: null, syncLockedUntil: null, updatedAt: now })
      .where(own),
    releaseLinks(userId, calendarId, now),
    ...detachAll(userId, now, { calendarId }),
  ])
}

/**
 * A deselect's release (#377): the calendar's `active` links, and the sentinel
 * links a reselect left unreleased (#751), with an iCalUID that still hold their row (or are a fallback master) become `detached`,
 * stamped `released_at` and `DESELECTED_ETAG`, so another selected calendar
 * holding the same meeting moves the link to itself (sync.ts, `readDonors`)
 * instead of importing a copy beside the kept row. A link with no iCalUID keeps
 * owning by Google id; an already released link keeps its stamp; a suppressed
 * link and a target-less one (a Cybond delete) keep owning, so a delete
 * sticks; a link the sync already detached keeps its row for good. It leaves
 * `updated_at` as the sync last wrote it, so the row's own stamp still tells
 * whether the person edited the row when the link moves (#901).
 */
function releaseLinks(userId: string, calendarId: string, now: Date): BatchItem<'pg'> {
  return db
    .update(googleEventLinks)
    .set({ state: 'detached', etag: DESELECTED_ETAG, releasedAt: now })
    .where(
      and(
        userLinks(userId, calendarId),
        or(
          eq(googleEventLinks.state, 'active'),
          // A reselect left it detached, unreleased and unmoved: it owns again, so a
          // second deselect releases it again (#751). A sync's own detach has no sentinel.
          and(
            eq(googleEventLinks.state, 'detached'),
            eq(googleEventLinks.etag, DESELECTED_ETAG),
            isNull(googleEventLinks.releasedAt),
          ),
        ),
        isNotNull(googleEventLinks.icalUid),
        or(
          eq(googleEventLinks.kind, 'fallback'),
          isNotNull(googleEventLinks.eventId),
          isNotNull(googleEventLinks.seriesId),
        ),
      ),
    )
}

/** `userId`'s calendars for the Settings picker, primary first. No token or lease leaves here. */
export async function listImportCalendars(userId: string): Promise<ImportCalendarView[]> {
  return db
    .select({
      calendarId: googleImportCalendars.calendarId,
      summary: googleImportCalendars.summary,
      accessRole: googleImportCalendars.accessRole,
      isPrimary: googleImportCalendars.isPrimary,
      selected: googleImportCalendars.selected,
      lastSyncedAt: googleImportCalendars.lastSyncedAt,
      lastError: googleImportCalendars.lastError,
      lastSummary: googleImportCalendars.lastSummary,
    })
    .from(googleImportCalendars)
    .where(eq(googleImportCalendars.userId, userId))
    .orderBy(
      desc(googleImportCalendars.isPrimary),
      asc(googleImportCalendars.summary),
      asc(googleImportCalendars.calendarId),
    )
}

/**
 * Whether one of `userId`'s calendars is still selected. Read while Google is
 * not connected (#407): a disconnect whose import step failed (it clears the
 * tokens first), or a grant Google revoked, leaves calendars selected, and
 * Settings then offers to reconnect or to stop the import. One bounded
 * owner-scoped read, no row out.
 */
export async function hasSelectedImportCalendars(userId: string): Promise<boolean> {
  const rows = await db
    .select({ one: sql`1` })
    .from(googleImportCalendars)
    .where(and(eq(googleImportCalendars.userId, userId), eq(googleImportCalendars.selected, true)))
    .limit(1)
  return rows.length > 0
}

/** The held `series` links' series: the series "remove" ends. */
function heldSeriesIds(userId: string) {
  return db
    .select({ id: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .where(and(and(userLinks(userId), heldLink()), eq(googleEventLinks.kind, 'series')))
}

/** The condition that leaves out a fixed series' rows: "remove" never touches one. */
function notInFixedSeries(): SQL {
  return notExists(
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
  )
}

/**
 * The rows "remove" deletes, exactly the ones the sync itself may delete:
 * pending, unfixed and strictly after `now`, reached through a held link (its
 * own event, or an occurrence of its series), never a fixed series' row, and
 * never a row a check-in names (#876, `detachCheckedIn` below).
 */
function deleteRemovableRows(userId: string, now: Date): BatchItem<'pg'> {
  const heldLinks = and(userLinks(userId), heldLink())
  return db
    .delete(events)
    .where(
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
          inArray(events.seriesId, heldSeriesIds(userId)),
        ),
        notInFixedSeries(),
        noCheckIn(),
      ),
    )
}

/**
 * The rows the delete above kept for their check-in alone (#876, owner ruling
 * "Detach and keep": a lost check-in is worse than a visible duplicate). A
 * plain occurrence of a series "remove" ends, named by no link, leaves that
 * series as a one-off with its id, as the sync's series end does: no row of the
 * series then holds its master link, so `freeMasters` frees it and a reselect
 * imports the series afresh beside the kept row. A linked one keeps its link,
 * detached, as a fixed row does, and a reselect leaves it alone.
 */
function detachCheckedIn(userId: string, now: Date): BatchItem<'pg'> {
  return db
    .update(events)
    .set({ seriesId: null, updatedAt: now })
    .where(
      and(
        eq(events.userId, userId),
        eq(events.status, 'pending'),
        eq(events.fixed, false),
        gt(events.startAt, now),
        inArray(events.seriesId, heldSeriesIds(userId)),
        notInFixedSeries(),
        hasCheckIn(),
        notLinked(),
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
        and(userLinks(userId), heldLink()),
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
 * (`deleted`, so a later Restore brings it back, #406) first, so the link
 * delete after the row delete finds only the links whose rows this batch
 * deleted. Suppressions stay: a reselect never brings back what
 * the person deleted or what the first sync matched to their own event. A row
 * a check-in names is detached right after the row delete (#876), before
 * `freeMasters` reads which series still hold a row. The masters are freed
 * last, once their series are ended and their rows deleted.
 */
function removeRows(userId: string, now: Date): BatchItem<'pg'>[] {
  const heldLinks = and(userLinks(userId), heldLink())
  return [
    db
      .update(googleEventLinks)
      .set({ state: 'suppressed', suppression: 'deleted', updatedAt: now })
      .where(
        and(
          heldLinks,
          ne(googleEventLinks.kind, 'fallback'),
          isNull(googleEventLinks.eventId),
          isNull(googleEventLinks.seriesId),
        ),
      ),
    deleteRemovableRows(userId, now),
    detachCheckedIn(userId, now),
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
      .set({ until: now, updatedAt: SERIES_STAMP })
      .where(
        and(
          eq(eventSeries.userId, userId),
          eq(eventSeries.fixed, false),
          or(isNull(eventSeries.until), gt(eventSeries.until, now)),
          inArray(eventSeries.id, heldSeriesIds(userId)),
        ),
      ),
    freeMasters(userId, now),
  ]
}

/**
 * Stops `userId`'s import on disconnect. Both answers deselect every calendar
 * and free its lease (an in-flight sync's guard then rolls its batch back, even
 * after a reconnect and a re-select), clear its sync token,
 * detach the active links and reset each fallback master's `expanded_through`.
 * `remove` first deletes the imported rows the sync could delete and their
 * links, and the master links of the fallback masters and of the series it
 * ends, so a reselect imports them again; fixed, past, completed and checked-in
 * rows stay, their links detached (a checked-in plain occurrence leaves its series, #876).
 * Both first mark the series the links name as imported (`markImported`).
 */
export async function disconnectImport(
  userId: string,
  mode: ImportDisconnectMode,
  now: Date,
): Promise<void> {
  const removal = mode === 'remove' ? removeRows(userId, now) : []
  await db.batch([
    lockPerson(userId),
    markImported(userId),
    deselectAll(userId, now),
    ...removal,
    ...detachAll(userId, now),
  ])
}

/**
 * The links of a merged series that is gone: the person deleted it, or one it
 * was merged into since, so Restore brings its meeting back like any other they
 * deleted (cybond-specs#90). While that series stands, they stay.
 */
function mergedAway(userId: string, now: Date): SQL {
  const master = alias(googleEventLinks, 'merged_master')
  return and(
    isMergedLink(),
    inArray(googleEventLinks.kind, ['series', 'override', 'cancelled']),
    notExists(
      db
        .select({ id: master.id })
        .from(master)
        .where(
          and(
            eq(master.userId, googleEventLinks.userId),
            eq(master.calendarId, googleEventLinks.calendarId),
            sql`${master.seriesId} in ${standingSources(userId, now)}`,
            sql`${master.googleEventId} = coalesce(${googleEventLinks.recurringEventId}, ${googleEventLinks.googleEventId})`,
          ),
        ),
    ),
  )!
}

/**
 * Restore for one calendar. First the deleted days of its series come back, whether or not a link
 * is live (`restoreDeletedDays`, cybond-specs#91): a deselect lets a series go for good, and a
 * reselect does not link it again. Then it clears its deletes (the `suppressed` links marked
 * `deleted`, whose rows the person or Google's delete removed, and the held non-fallback links
 * with no target the sync has not marked yet), resets its fallback masters' `expanded_through` and
 * etag (`RESTORED_ETAG`) and clears its token, so the next run is a full list that imports those
 * items again. A first-sync match, or a suppression of no known kind, stays (#406): a row the
 * import does not own stands for it, so clearing it would import a second copy. It also frees the
 * lease: an in-flight sync's guard then matches no row and its batch rolls back (lost-lease),
 * never storing its token over Restore's.
 */
export async function restoreImport(userId: string, calendarId: string, now: Date): Promise<void> {
  const own = and(userLinks(userId), eq(googleEventLinks.calendarId, calendarId))
  // Before the links go: a day Google itself moved or cancelled is still known
  // from them, so no session is made that the next run would make as well.
  const named = await db
    .select({ seriesId: googleEventLinks.seriesId })
    .from(googleEventLinks)
    .where(
      and(
        own,
        eq(googleEventLinks.kind, 'series'),
        isNotNull(googleEventLinks.seriesId),
        // A merged one makes no sessions: its own days wait for Undo (`ownDaysOnly`, cybond-specs#90).
        sql`${googleEventLinks.seriesId} not in ${standingSources(userId, now)}`,
      ),
    )
  await restoreDeletedDays(userId, new Set(named.map(({ seriesId }) => seriesId!)), now)
  await db.batch([
    lockPerson(userId),
    db
      .delete(googleEventLinks)
      .where(
        and(
          own,
          or(
            and(
              eq(googleEventLinks.state, 'suppressed'),
              eq(googleEventLinks.suppression, 'deleted'),
            ),
            and(
              heldLink(),
              ne(googleEventLinks.kind, 'fallback'),
              isNull(googleEventLinks.eventId),
              isNull(googleEventLinks.seriesId),
            ),
            mergedAway(userId, now),
          ),
        ),
      ),
    ownDaysOnly(userId, calendarId, now),
    db
      .update(googleEventLinks)
      .set({ etag: RESTORED_ETAG, expandedThrough: null, updatedAt: now })
      // A deselected master keeps its sentinel (#377): it still marks a released link.
      .where(
        and(own, eq(googleEventLinks.kind, 'fallback'), ne(googleEventLinks.etag, DESELECTED_ETAG)),
      ),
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
