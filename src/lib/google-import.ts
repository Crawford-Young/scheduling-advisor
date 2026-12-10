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
 */
export const GOOGLE_LINK_KINDS = ['event', 'series', 'override', 'instance', 'cancelled'] as const
export type GoogleLinkKind = (typeof GOOGLE_LINK_KINDS)[number]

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
