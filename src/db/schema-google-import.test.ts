import { getTableName } from 'drizzle-orm'
import { getTableConfig, type PgColumn, type PgTable } from 'drizzle-orm/pg-core'
import { eventSeries, events, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import {
  GOOGLE_CALENDAR_ACCESS_ROLES,
  GOOGLE_LINK_KINDS,
  GOOGLE_LINK_STATES,
  GOOGLE_LINK_SUPPRESSIONS,
} from '@/lib/google-import'

// cybond-specs#44: Google Calendar import (migration 0043). One state row per
// person per Google calendar, and one link row per imported Google event,
// override or cancelled instance, or fallback master. Every instant is a
// timestamptz; every row goes with its owner, and a link goes with its
// calendar's state row, but outlives the Cybond row it points at.
// tests/integration/google-import-schema.pg.test.ts proves the same rules on
// a real Postgres.

const TIMESTAMPTZ = 'timestamp with time zone'

function expectInstants(columns: readonly PgColumn[]): void {
  for (const column of columns) expect(column.getSQLType()).toBe(TIMESTAMPTZ)
}

function foreignKeysOf(table: PgTable): [string, string, PgTable, string][] {
  return getTableConfig(table)
    .foreignKeys.map((fk): [string, string, PgTable, string] => {
      const reference = fk.reference()
      return [
        reference.columns.map((column) => column.name).join(','),
        reference.foreignColumns.map((column) => column.name).join(','),
        reference.foreignTable,
        fk.onDelete ?? 'no action',
      ]
    })
    .sort((a, b) => a[0].localeCompare(b[0]))
}

function indexesOf(table: PgTable): [string, string[], boolean, boolean][] {
  return getTableConfig(table)
    .indexes.map((index): [string, string[], boolean, boolean] => [
      index.config.name!,
      index.config.columns.map((column) => (column as PgColumn).name),
      index.config.unique,
      index.config.where !== undefined,
    ])
    .sort((a, b) => a[0].localeCompare(b[0]))
}

function checkNamesOf(table: PgTable): string[] {
  return getTableConfig(table)
    .checks.map((c) => c.name)
    .sort()
}

describe('googleImportCalendars', () => {
  it('keys one state row per person per Google calendar', () => {
    expect(getTableName(googleImportCalendars)).toBe('google_import_calendars')
    const [primaryKey] = getTableConfig(googleImportCalendars).primaryKeys
    expect(primaryKey!.columns.map((column) => column.name)).toEqual(['user_id', 'calendar_id'])
    expect(getTableConfig(googleImportCalendars).primaryKeys).toHaveLength(1)
  })

  it('holds the picker fields, the selection and the sync state', () => {
    const t = googleImportCalendars
    expect(t.summary.notNull).toBe(true)
    expect(t.timeZone.notNull).toBe(false)
    expect(t.accessRole.notNull).toBe(true)
    expect(t.accessRole.enumValues).toEqual([...GOOGLE_CALENDAR_ACCESS_ROLES])
    expect(t.isPrimary.notNull).toBe(true)
    expect(t.isPrimary.default).toBe(false)
    // Nothing is imported until the person picks it.
    expect(t.selected.notNull).toBe(true)
    expect(t.selected.default).toBe(false)
    expect(t.syncToken.notNull).toBe(false)
    expect(t.firstSyncedAt.notNull).toBe(false)
    expect(t.lastSyncedAt.notNull).toBe(false)
    expect(t.lastError.notNull).toBe(false)
    expect(t.lastErrorAt.notNull).toBe(false)
    expect(t.lastSummary.notNull).toBe(false)
    expect(t.lastSummary.getSQLType()).toBe('jsonb')
    expect(t.syncLockedUntil.notNull).toBe(false)
    // Google's calendar colour (#674): nullable text with no default, a #rrggbb
    // hex validated by the writer; null renders as before.
    expect(t.backgroundColor.name).toBe('background_color')
    expect(t.backgroundColor.getSQLType()).toBe('text')
    expect(t.backgroundColor.notNull).toBe(false)
    expect(t.backgroundColor.hasDefault).toBe(false)
    expect(t.createdAt.notNull).toBe(true)
    expect(t.updatedAt.notNull).toBe(true)
  })

  it('stores every instant as a timestamptz', () => {
    const t = googleImportCalendars
    expectInstants([
      t.firstSyncedAt,
      t.lastSyncedAt,
      t.lastErrorAt,
      t.syncLockedUntil,
      t.createdAt,
      t.updatedAt,
    ])
  })

  it('carries a nullable adoption cursor, a (released_at, id) keyset with no FK (#377, migration 0051)', () => {
    const t = googleImportCalendars
    expect(t.adoptCursorReleasedAt.name).toBe('adopt_cursor_released_at')
    expect(t.adoptCursorReleasedAt.notNull).toBe(false)
    expect(t.adoptCursorReleasedAt.hasDefault).toBe(false)
    expectInstants([t.adoptCursorReleasedAt])
    expect(t.adoptCursorLinkId.name).toBe('adopt_cursor_link_id')
    expect(t.adoptCursorLinkId.getSQLType()).toBe('uuid')
    expect(t.adoptCursorLinkId.notNull).toBe(false)
    expect(t.adoptCursorLinkId.hasDefault).toBe(false)
  })

  it('goes with its owner and is indexed by last sync and guarded by its checks', () => {
    expect(foreignKeysOf(googleImportCalendars)).toEqual([['user_id', 'id', users, 'cascade']])
    expect(indexesOf(googleImportCalendars)).toEqual([
      ['google_import_calendars_selected_idx', ['last_synced_at'], false, true],
    ])
    expect(checkNamesOf(googleImportCalendars)).toEqual([
      'google_import_calendars_access_role_valid',
      'google_import_calendars_calendar_id_not_alias',
      'google_import_calendars_last_error_length',
    ])
  })
})

describe('GOOGLE_LINK_KINDS', () => {
  it('names a fallback kind for a master Cybond cannot repeat', () => {
    expect(GOOGLE_LINK_KINDS).toContain('fallback')
  })
})

describe('GOOGLE_LINK_STATES', () => {
  it('names a live, a suppressed and a detached link', () => {
    expect([...GOOGLE_LINK_STATES]).toEqual(['active', 'suppressed', 'detached'])
  })
})

describe('GOOGLE_LINK_SUPPRESSIONS', () => {
  it('names a first-sync match and a deleted row (#406)', () => {
    expect([...GOOGLE_LINK_SUPPRESSIONS]).toEqual(['match', 'deleted'])
  })
})

describe('googleEventLinks', () => {
  it('links one Google event per person and calendar', () => {
    expect(getTableName(googleEventLinks)).toBe('google_event_links')
    const [unique] = getTableConfig(googleEventLinks).uniqueConstraints
    expect(unique!.name).toBe('google_event_links_user_calendar_event_unique')
    expect(unique!.columns.map((column) => column.name)).toEqual([
      'user_id',
      'calendar_id',
      'google_event_id',
    ])
    expect(getTableConfig(googleEventLinks).uniqueConstraints).toHaveLength(1)
  })

  it('points at either a Cybond event or a series, with the Google instance fields', () => {
    const t = googleEventLinks
    expect(t.id.primary).toBe(true)
    expect(t.calendarId.notNull).toBe(true)
    expect(t.googleEventId.notNull).toBe(true)
    expect(t.recurringEventId.notNull).toBe(false)
    expect(t.originalStartAt.notNull).toBe(false)
    expect(t.kind.notNull).toBe(true)
    expect(t.kind.enumValues).toEqual([...GOOGLE_LINK_KINDS])
    expect(t.eventId.notNull).toBe(false)
    expect(t.seriesId.notNull).toBe(false)
    expect(t.etag.notNull).toBe(true)
    expect(t.exdates.notNull).toBe(true)
    expect(t.exdates.getSQLType()).toBe('jsonb')
    expect(t.exdates.default).toEqual([])
    expect(t.state.notNull).toBe(true)
    expect(t.state.default).toBe('active')
    expect(t.state.enumValues).toEqual([...GOOGLE_LINK_STATES])
    // A first-sync match is a suppressed link, not a flag on a live one.
    expect('matchedExisting' in t).toBe(false)
    // How far a fallback master's instances have been expanded.
    expect(t.expandedThrough.notNull).toBe(false)
    expectInstants([t.originalStartAt, t.expandedThrough, t.createdAt, t.updatedAt])
  })

  it('cascades from its owner and its calendar state, and outlives its event and series', () => {
    expect(foreignKeysOf(googleEventLinks)).toEqual([
      ['event_id', 'id', events, 'set null'],
      ['series_id', 'id', eventSeries, 'set null'],
      ['user_id', 'id', users, 'cascade'],
      ['user_id,calendar_id', 'user_id,calendar_id', googleImportCalendars, 'cascade'],
    ])
  })

  it('indexes the sync lookups and keeps one link per event and per series master', () => {
    expect(indexesOf(googleEventLinks)).toEqual([
      ['google_event_links_event_id_unique', ['event_id'], true, false],
      [
        'google_event_links_master_idx',
        ['user_id', 'calendar_id', 'recurring_event_id'],
        false,
        true,
      ],
      ['google_event_links_series_id_idx', ['series_id'], false, false],
      ['google_event_links_series_master_unique', ['series_id'], true, true],
      ['google_event_links_user_ical_uid_idx', ['user_id', 'ical_uid'], false, true],
    ])
  })

  it('carries a nullable iCalUID and release stamp, filled by the sync (#377, migration 0050)', () => {
    const t = googleEventLinks
    expect(t.icalUid.name).toBe('ical_uid')
    expect(t.icalUid.notNull).toBe(false)
    expect(t.icalUid.hasDefault).toBe(false)
    expect(t.releasedAt.name).toBe('released_at')
    expect(t.releasedAt.notNull).toBe(false)
    expect(t.releasedAt.hasDefault).toBe(false)
    expectInstants([t.releasedAt])
  })

  it('carries a nullable suppression kind, set on a suppressed link only (#406, migration 0058)', () => {
    const t = googleEventLinks
    expect(t.suppression.name).toBe('suppression')
    expect(t.suppression.getSQLType()).toBe('text')
    expect(t.suppression.notNull).toBe(false)
    // No default: a link the old code writes reads null, which Restore keeps.
    expect(t.suppression.hasDefault).toBe(false)
    expect(t.suppression.enumValues).toEqual([...GOOGLE_LINK_SUPPRESSIONS])
  })

  it('checks the target, the kind and its shape in the database', () => {
    expect(checkNamesOf(googleEventLinks)).toEqual([
      'google_event_links_calendar_id_not_alias',
      'google_event_links_exdates_series_only',
      'google_event_links_expanded_through_fallback_only',
      'google_event_links_kind_shape',
      'google_event_links_kind_valid',
      'google_event_links_state_valid',
      'google_event_links_suppression_valid',
      'google_event_links_target_count',
    ])
  })
})
