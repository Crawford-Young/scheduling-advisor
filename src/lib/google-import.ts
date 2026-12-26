// Google Calendar import (cybond-specs#44): Google to Cybond, one way.
// Client-safe: this module must never import `@/db` (the schema imports its
// constants). Model and rules: docs/agents/google-import.md.

import { z } from 'zod'
import type { CalendarProvider } from '@/lib/calendar-provider'

/**
 * What a `google_event_links` row stands for. Also a CHECK on the table, so
 * changing this list is a schema change that needs its own migration.
 * - `event`: a one-off Google event, linked to a Cybond event.
 * - `series`: a recurring master Cybond can repeat, linked to a Cybond series.
 * - `override`: an edited instance of such a master, linked to its kept event.
 * - `instance`: one expanded instance of a master Cybond cannot repeat yet,
 *   linked to a single Cybond event.
 * - `cancelled`: a cancelled instance of a linked master, linked to the series
 *   as a skipped slot (no Cybond event).
 * - `fallback`: a recurring master Cybond cannot repeat yet. It has no Cybond
 *   row (its instances are imported one by one as `instance` rows) and records
 *   how far they have been expanded.
 */
export const GOOGLE_LINK_KINDS = [
  'event',
  'series',
  'override',
  'instance',
  'cancelled',
  'fallback',
] as const
export type GoogleLinkKind = (typeof GOOGLE_LINK_KINDS)[number]

/**
 * The state of a `google_event_links` row. Also a CHECK on the table, so
 * changing this list is a schema change that needs its own migration.
 * - `active`: a live link. Its target can be gone (the person deleted the
 *   Cybond row: the foreign keys SET NULL), and the sync then treats it as
 *   suppressed and marks it so.
 * - `suppressed`: a Google id deliberately mapped to nothing: a first-sync
 *   title-and-start match, or a row the person deleted in Cybond. It has no
 *   target, and a resync never imports it again. Its `suppression` says which
 *   (`GOOGLE_LINK_SUPPRESSIONS`).
 * - `detached`: the calendar was deselected or disconnected with "keep" (or
 *   the sync left a row it may not change). The link keeps its target and the
 *   sync never writes it again: a reselect leaves it detached, so the kept row
 *   stays a plain Cybond row and is never imported a second time.
 */
export const GOOGLE_LINK_STATES = ['active', 'suppressed', 'detached'] as const
export type GoogleLinkState = (typeof GOOGLE_LINK_STATES)[number]

/**
 * Why a `suppressed` link maps its Google id to nothing (#406). Also a CHECK
 * on the table (NULL passes), so changing this list needs its own migration.
 * - `match`: a row the import does not own stands for the item: a first-sync
 *   title-and-start match to the person's own event, or a child whose slot
 *   another row holds. Restore keeps it, so it never imports a second copy.
 * - `deleted`: the item's row is gone, deleted by the person in Cybond or by
 *   the sync on Google's delete. Restore clears it and the item comes back.
 * A suppressed link with none (written before 0058, or by code that names no
 * kind) is kept by Restore, as a match is.
 */
export const GOOGLE_LINK_SUPPRESSIONS = ['match', 'deleted'] as const
export type GoogleLinkSuppression = (typeof GOOGLE_LINK_SUPPRESSIONS)[number]

/**
 * The etag a deselect stores on the links it releases (#377): `detached`, with
 * `released_at` set, so another selected calendar holding the same meeting
 * moves the link instead of importing a copy. Every read of a deselected link
 * compares against this one value. Google's etags are quoted (a missing one
 * reads ''), so no listed item's etag ever equals it, and a moved link is
 * always rewritten from its new calendar's copy.
 */
export const DESELECTED_ETAG = 'deselected'

/** Google's `calendarList` access roles. Also a CHECK on `google_import_calendars`. */
export const GOOGLE_CALENDAR_ACCESS_ROLES = ['owner', 'writer', 'reader', 'freeBusyReader'] as const
export type GoogleCalendarAccessRole = (typeof GOOGLE_CALENDAR_ACCESS_ROLES)[number]

/** Longest stored sync error, in characters. Also a CHECK on `google_import_calendars`. */
export const MAX_IMPORT_ERROR_LENGTH = 200

/** Owner ruling: the first sync imports one-off events from this many days back. */
export const FIRST_SYNC_PAST_DAYS = 30

/**
 * Owner ruling, no scheduler: a read syncs the person's import on demand once
 * their newest attempt (a success, a recorded failure or a killed run's leftover
 * lease) is more than this old.
 */
export const SYNC_INTERVAL_MINUTES = 60

/**
 * The Settings page's `maxDuration` (#407 review): its server actions, and the
 * `after()` a pick schedules, die that long after their request starts, so
 * their sync rounds take their deadline from it. Next reads `maxDuration` as a
 * literal, so the page spells it out and its test pins the two together.
 */
export const SETTINGS_MAX_DURATION_S = 60

/**
 * The request a sync round runs within (#407 review): when it started (epoch
 * ms, read first thing in the action or route handler) and its route's
 * `maxDuration`. The round's leases end at that deadline, less a margin.
 */
export interface SyncLifetime {
  readonly startedMs: number
  readonly maxDurationS: number
}

/**
 * The `last_error` of a run that outlived its own lease (#407 review): its
 * batch rolled back, so it saved nothing. Recorded so Settings names the cause
 * and the on-demand sync waits out `SYNC_INTERVAL_MINUTES` before retrying.
 */
export const SYNC_LEASE_EXPIRED_ERROR = 'write:LeaseExpired'

/**
 * The two answers to "keep or remove the imported rows?" on disconnect: `keep`
 * detaches the links, `remove` deletes the rows the sync itself could delete.
 */
export const IMPORT_DISCONNECT_MODES = ['keep', 'remove'] as const
export type ImportDisconnectMode = (typeof IMPORT_DISCONNECT_MODES)[number]

/** What a round of calendar syncs did ("Sync now" and the on-demand sync), per outcome. */
export interface GoogleSyncTally {
  readonly synced: number
  /** The run failed; the calendar's `last_error` says at which stage. */
  readonly failed: number
  /** Not run: deselected, or another run holds the calendar's lease. */
  readonly skipped: number
  /**
   * Ran, but another run took its lease over (or the calendar was deselected)
   * before it wrote: nothing applied, no error. A run whose own lease ran out
   * is `failed` (`SYNC_LEASE_EXPIRED_ERROR`).
   */
  readonly lostLease: number
}

/** A round with a time hold ("Sync now", a pick's first sync): its tally and what it left. */
export interface SyncNowTally extends GoogleSyncTally {
  /** Not started: under half the round's hold was left (#407). A later round syncs them. */
  readonly deferred: number
}

/** A `calendarList` id is an address or a generated one; anything longer is not one. */
export const MAX_CALENDAR_ID_LENGTH = 1024
/** Google's alias for the primary calendar: never a stored key (the tables CHECK it). */
const PRIMARY_ALIAS = 'primary'

const calendarIdSchema = z
  .string()
  .min(1)
  .max(MAX_CALENDAR_ID_LENGTH)
  .refine((id) => id !== PRIMARY_ALIAS, 'Use the calendar id, not the primary alias')

/** Restore's input: one of the caller's calendars. No other key. */
export const restoreImportSchema = z.strictObject({ calendarId: calendarIdSchema })

/** The picker's input: select or deselect one of the caller's calendars. No other key. */
export const selectImportCalendarSchema = z.strictObject({
  calendarId: calendarIdSchema,
  selected: z.boolean(),
})

/**
 * A calendar's colour as stored (#674): calendarList's `backgroundColor` when
 * it is a `#rrggbb` hex, lower-cased. Google sends one for every calendar; the
 * check keeps anything else (a CSS keyword, a function, markup) out of a column
 * the calendar page will put in a style.
 */
const calendarColorSchema = z
  .string()
  .regex(/^#[0-9a-f]{6}$/i)
  .transform((hex) => hex.toLowerCase())

/** The storable colour of a calendarList entry, or null for anything that is not `#rrggbb`. */
export function googleCalendarColor(value: unknown): string | null {
  const parsed = calendarColorSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

/** Whether a calendar can be picked: a free/busy calendar's events cannot be listed. */
export function canImportCalendar(accessRole: GoogleCalendarAccessRole): boolean {
  return accessRole !== 'freeBusyReader'
}

/** Disconnect's optional input: what to do with the imported rows. No other key. */
export const disconnectImportSchema = z
  .strictObject({ imported: z.enum(IMPORT_DISCONNECT_MODES) })
  .optional()

/** A refused or failed import action, for the Settings copy. */
export interface GoogleImportActionError {
  readonly error: string
  readonly code: 'unauthorized' | 'rate_limited' | 'invalid' | 'not_connected' | 'failed'
}

/** An import action that ran: what it answers. */
export interface GoogleImportDone<T> {
  readonly data: T
}

/** "Sync now": the tally of the caller's selected calendars, or why it did not run. */
export type SyncNowResult = GoogleImportDone<SyncNowTally> | GoogleImportActionError

/** Restore: done (the next run re-imports), or why not. */
export type RestoreImportResult = GoogleImportDone<null> | GoogleImportActionError

/** The calendar list refresh's own refusal: Google says its Calendar API is off for Cybond. */
export interface RefreshCalendarsNotSetUp {
  readonly error: string
  readonly code: 'not_set_up'
}

/** Any refusal an import action answers, for the Settings copy. */
export type GoogleImportRefusal = GoogleImportActionError | RefreshCalendarsNotSetUp

/** How many calendars Google listed. */
interface CalendarsListed {
  readonly calendars: number
}

/** The calendar list refresh: how many calendars Google listed, or why it did not run. */
export type RefreshCalendarsResult = GoogleImportDone<CalendarsListed> | GoogleImportRefusal

/** Select or deselect: done, or why not. */
export type SelectImportCalendarResult = GoogleImportDone<null> | GoogleImportActionError

/** One of the caller's calendars as the Settings picker shows it. */
export interface ImportCalendarView {
  readonly calendarId: string
  readonly summary: string
  readonly accessRole: GoogleCalendarAccessRole
  readonly isPrimary: boolean
  readonly selected: boolean
  readonly lastSyncedAt: Date | null
  /** `stage:errorName`, never a message. */
  readonly lastError: string | null
  readonly lastSummary: GoogleImportSummary | null
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`
}

/** "Sync now"'s tally as one plain sentence for Settings. */
export function syncTallyText({
  synced,
  failed,
  skipped,
  lostLease,
  deferred,
}: SyncNowTally): string {
  if (synced + failed + skipped + lostLease + deferred === 0) return 'No calendars are selected.'
  const parts = [`${plural(synced, 'calendar', 'calendars')} synced`]
  if (failed > 0) parts.push(`${failed} failed`)
  if (skipped > 0) parts.push(`${skipped} skipped (already syncing)`)
  if (lostLease > 0) parts.push(`${lostLease} interrupted`)
  if (deferred > 0) parts.push(`${deferred} not started (press Sync now again)`)
  return `${parts.join(', ')}.`
}

/** Counts from a calendar's last sync, kept for the Settings summary. */
export interface GoogleImportSummary {
  readonly created: number
  readonly updated: number
  readonly removed: number
  /** Single events imported from repeating items Cybond cannot repeat yet. */
  readonly fallbackEvents: number
  /** The repeating items those single events came from. */
  readonly fallbackMasters: number
  /**
   * New sessions of a changed series a sharing choice holds because they stand beside
   * the one it was made for (cybond-specs#64); absent when there are none.
   */
  readonly heldNearby?: number
  /** The mapper version of the run that stored it (`MAPPER_VERSION`); absent before #756. */
  readonly mapperVersion?: number
  /**
   * Set once a run listed this calendar in full to backfill iCalUIDs (#377) and
   * carried forward after, so the backfill runs once per calendar (#736).
   */
  readonly uidBackfilled?: boolean
  /**
   * The instant (ISO) of the run that stored these counts (#413). Only a run that
   * changed something replaces the counts, so this is the last change, not the last
   * check; absent on a row stored before it, and on a summary a run just planned.
   */
  readonly changedAt?: string
}

/** Whether a run created, updated or removed anything (fallback events count with `created`). */
export function hasImportChanges(summary: GoogleImportSummary): boolean {
  return summary.created + summary.updated + summary.removed > 0
}

/**
 * The summary a run stores (#413): the last change, not the last run. A run with no
 * changes leaves the stored counts and `changedAt` alone and moves only the mapper
 * version, which `needsRemap` reads, so a remap run that changed nothing does not
 * remap again. A first run, or one that changed something, stores its own counts.
 */
export function nextStoredSummary(
  previous: GoogleImportSummary | null,
  run: GoogleImportSummary,
  now: Date,
  mapperVersion: number,
): GoogleImportSummary {
  if (previous !== null && !hasImportChanges(run)) return { ...previous, mapperVersion }
  return { ...run, mapperVersion, changedAt: now.toISOString() }
}

/** A calendar's last sync summary as one plain line for Settings. */
export function importSummaryText(summary: GoogleImportSummary): string {
  const parts: string[] = []
  if (summary.created > 0) parts.push(`${summary.created} added`)
  if (summary.updated > 0) parts.push(`${summary.updated} updated`)
  if (summary.removed > 0) parts.push(`${summary.removed} removed`)
  if (summary.fallbackMasters > 0) {
    parts.push(
      `${plural(summary.fallbackEvents, 'event', 'events')} from ${plural(summary.fallbackMasters, 'repeating item', 'repeating items')} Cybond can't repeat yet`,
    )
  }
  if (summary.heldNearby) {
    parts.push(
      `${plural(summary.heldNearby, 'nearby session', 'nearby sessions')} kept less visible`,
    )
  }
  return parts.length > 0 ? parts.join(', ') : 'No changes'
}

/**
 * The loop marker: the `extendedProperties.private` key every event Cybond
 * inserts into Google carries, so the import skips it instead of bringing it
 * back as a duplicate. A private property stays on this calendar's copy of the
 * event; attendees' copies do not carry it.
 */
export const CYBOND_EVENT_ID_PROPERTY = 'cybondEventId'

/**
 * The marker value on an insert with no Cybond event behind it (today's only
 * insert, the schedule suggestion card, creates no Cybond row).
 */
export const NO_CYBOND_EVENT = 'none'

/** The slice of a Google event the marker check reads (fits `calendar_v3.Schema$Event`). */
export interface GoogleEventMarkerShape {
  readonly extendedProperties?: {
    readonly private?: Readonly<Record<string, string>> | null
    /** Shared properties are visible to every attendee's copy: never the marker. */
    readonly shared?: Readonly<Record<string, string>> | null
  } | null
}

/** True when Cybond inserted this event into Google (it carries the private marker). */
export function isCybondInserted(event: GoogleEventMarkerShape): boolean {
  const value = event.extendedProperties?.private?.[CYBOND_EVENT_ID_PROPERTY]
  return typeof value === 'string' && value.length > 0
}

/**
 * True when the marker names a real Cybond event: the sync skips these, since
 * the person's Cybond row already stands for them. The `NO_CYBOND_EVENT` marker
 * (the schedule suggestion card's insert, which made no Cybond row) is false
 * here, so that event IS imported (ruling recorded on
 * Crawford-Young/cybond-specs#44, 2026-12-10).
 */
export function hasCybondEventRow(event: GoogleEventMarkerShape): boolean {
  return (
    isCybondInserted(event) &&
    event.extendedProperties?.private?.[CYBOND_EVENT_ID_PROPERTY] !== NO_CYBOND_EVENT
  )
}

/**
 * The person's own rows an import link points at (`importedTargets`,
 * `src/server/google-import/links.ts`): Cybond ids only, never a Google id.
 * Server-side only; the client gets one `ImportMark` per row. The event sets hold
 * pending events that start strictly after the read's `now` only.
 */
export interface ImportedTargets {
  /**
   * Events the sync still writes through a link of their own: a one-off, an
   * override or a fallback master's instance whose link is `active` and, for
   * the last two, whose master's link is live too.
   */
  readonly eventIds: ReadonlySet<string>
  /**
   * Events with a link of their own that the sync leaves alone
   * (scheduling-advisor#450): the link is `detached`, or its master's link is
   * no longer live. Never marked through their series.
   */
  readonly keptEventIds: ReadonlySet<string>
  /** Series with an `active` master link, fixed or not. */
  readonly seriesIds: ReadonlySet<string>
  /** The `seriesIds` that are not fixed: Google regenerates only their occurrences. */
  readonly unfixedSeriesIds: ReadonlySet<string>
  /** Every id above, event or series, whose link is to an Outlook calendar; the rest are Google's. */
  readonly outlookIds: ReadonlySet<string>
}

/**
 * The Google calendar colour of the person's own imported rows (#674 part C,
 * `importedColors`, `src/server/google-import/links.ts`): their own event and
 * series ids only, each with its calendar's stored `background_color`.
 * Server-side only; the calendar page puts one colour on each of the owner's
 * own events and nothing else of it leaves the server.
 */
export interface ImportedColors {
  /** Events with a link of their own (active or kept), by event id. */
  readonly events: ReadonlyMap<string, string>
  /** Series with a master link (active or kept), by series id. */
  readonly series: ReadonlyMap<string, string>
}

/** The fields of an event that decide its imported colour. */
export interface ImportColorEvent {
  readonly id: string
  readonly seriesId: string | null
  /** The named colour the person picked on the event; null when none. */
  readonly color: string | null
}

/**
 * The chip colour an event takes from its Google calendar, or null for the
 * normal palette. A colour the person picked on the event wins (null here),
 * as the library's named colour replaces `colorHex`. Otherwise the event's own
 * link's colour, then its series' colour, each re-checked as `#rrggbb`: a
 * stored value that is not one gives null, never a nearest named colour
 * (owner ruling).
 */
export function importedEventColor(event: ImportColorEvent, colors: ImportedColors): string | null {
  if (event.color !== null) return null
  const stored =
    colors.events.get(event.id) ??
    (event.seriesId === null ? undefined : colors.series.get(event.seriesId))
  return googleCalendarColor(stored)
}

/** The fields of an event that decide whether the import still writes it. */
export interface ImportWritableEvent {
  readonly id: string
  readonly seriesId: string | null
  readonly status: 'pending' | 'completed'
  readonly startAt: Date | null
}

/**
 * Whether a Google change would rewrite this event while it is not fixed
 * (scheduling-advisor#444): it is pending and starts strictly after `now` (the
 * sync's own rule, "A Google edit follows the delete rule"), and the sync
 * writes it through its own link, or it has no link of its own and is an
 * occurrence of an imported series that is not fixed (a fixed series is
 * detached, never rewritten). An event the sync keeps (`keptEventIds`, #450)
 * is never marked through its series: the sync skips its link and a series
 * rebuild never clears a linked row. The event's own `fixed` is left to the
 * edit dialog, which reads its live Fixed switch.
 */
export function eventFollowsGoogle(
  event: ImportWritableEvent,
  targets: ImportedTargets,
  now: Date,
): boolean {
  if (event.status !== 'pending' || event.startAt === null || event.startAt <= now) return false
  if (targets.eventIds.has(event.id)) return true
  if (targets.keptEventIds.has(event.id)) return false
  return event.seriesId !== null && targets.unfixedSeriesIds.has(event.seriesId)
}

/** All the client learns of a row's import, for the edit dialog's note. */
export interface ImportMark {
  /** A change in the calendar it came from would rewrite the row while it is not fixed (#444). */
  readonly imported: boolean
  /** Whose calendar that is, on an imported row only; absent reads as Google. */
  readonly importedFrom?: CalendarProvider
}

/** An event's `ImportMark`: `eventFollowsGoogle`, and whose calendar it follows. */
export function importMark(
  event: ImportWritableEvent,
  targets: ImportedTargets,
  now: Date,
): ImportMark {
  if (!eventFollowsGoogle(event, targets, now)) return { imported: false }
  const { id, seriesId } = event
  const { outlookIds } = targets
  const fromOutlook = outlookIds.has(id) || (seriesId !== null && outlookIds.has(seriesId))
  return fromOutlook ? { imported: true, importedFrom: 'outlook' } : { imported: true }
}

/** A series' `ImportMark`: an `active` master link writes it, fixed or not. */
export function seriesImportMark(seriesId: string, targets: ImportedTargets): ImportMark {
  if (!targets.seriesIds.has(seriesId)) return { imported: false }
  return targets.outlookIds.has(seriesId)
    ? { imported: true, importedFrom: 'outlook' }
    : { imported: true }
}

/**
 * The edit dialog's imported note, re-checked against the clock when it opens
 * (#453). The server's `imported` answer was computed at render with
 * `eventFollowsGoogle`, whose first test is "starts after now"; on a page left
 * open the event may have started since, and Google no longer writes it. The
 * server answer can only go from true to false this way, never the reverse.
 */
export function importNoteApplies(
  imported: boolean | undefined,
  startAt: string | null,
  now: Date = new Date(),
): boolean {
  return imported === true && startAt !== null && new Date(startAt) > now
}
