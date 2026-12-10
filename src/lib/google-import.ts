// Google Calendar import (cybond-specs#44): Google to Cybond, one way.
// Client-safe: this module must never import `@/db` (the schema imports its
// constants). Model and rules: docs/agents/google-import.md.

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
 *   target, and a resync never imports it again.
 * - `detached`: the calendar was deselected or disconnected with "keep". The
 *   link keeps its target, and a reselect re-attaches it without a second import.
 */
export const GOOGLE_LINK_STATES = ['active', 'suppressed', 'detached'] as const
export type GoogleLinkState = (typeof GOOGLE_LINK_STATES)[number]

/** Google's `calendarList` access roles. Also a CHECK on `google_import_calendars`. */
export const GOOGLE_CALENDAR_ACCESS_ROLES = ['owner', 'writer', 'reader', 'freeBusyReader'] as const
export type GoogleCalendarAccessRole = (typeof GOOGLE_CALENDAR_ACCESS_ROLES)[number]

/** Longest stored sync error, in characters. Also a CHECK on `google_import_calendars`. */
export const MAX_IMPORT_ERROR_LENGTH = 200

/** Owner ruling: the first sync imports one-off events from this many days back. */
export const FIRST_SYNC_PAST_DAYS = 30

/** Owner ruling: the scheduled sync runs this often. */
export const SYNC_INTERVAL_MINUTES = 60

/** Counts from a calendar's last sync, kept for the Settings summary. */
export interface GoogleImportSummary {
  readonly created: number
  readonly updated: number
  readonly removed: number
  /** Single events imported from repeating items Cybond cannot repeat yet. */
  readonly fallbackEvents: number
  /** The repeating items those single events came from. */
  readonly fallbackMasters: number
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
 * here, so that event IS imported (owner ruling on the slice 1 ISSUE).
 */
export function hasCybondEventRow(event: GoogleEventMarkerShape): boolean {
  return (
    isCybondInserted(event) &&
    event.extendedProperties?.private?.[CYBOND_EVENT_ID_PROPERTY] !== NO_CYBOND_EVENT
  )
}
