import { describe, expect, it } from 'vitest'
import { getTableConfig, type PgColumn } from 'drizzle-orm/pg-core'
import { events, eventSeries, sessionSharingChoices, users } from '@/db/schema'

// cybond-specs#64: the sharing a person chose for one session of a series.
// tests/integration/session-sharing-migration.pg.test.ts proves the rules on a real Postgres.

const config = getTableConfig(sessionSharingChoices)

describe('session_sharing_choices', () => {
  it('goes with its person and its series, and points at no event', () => {
    expect(config.name).toBe('session_sharing_choices')
    const keys = config.foreignKeys.map((key) => [key.reference().foreignTable, key.onDelete])
    expect(keys).toEqual([
      [users, 'cascade'],
      [eventSeries, 'cascade'],
    ])
  })

  it('holds one choice per original start and time of day of a series', () => {
    const indexes = config.indexes.map(({ config: { unique, columns } }) => ({
      unique,
      columns: columns.map((column) => (column as PgColumn).name),
    }))
    expect(indexes).toEqual([
      { unique: true, columns: ['series_id', 'original_start_at', 'series_slot'] },
      { unique: false, columns: ['user_id'] },
    ])
  })

  it('holds instants as timestamptz, and checks its level, its lists and that a part is chosen', () => {
    const { originalStartAt, createdAt, updatedAt } = sessionSharingChoices
    for (const column of [originalStartAt, createdAt, updatedAt]) {
      expect(column.getSQLType()).toBe('timestamp with time zone')
      expect(column.notNull).toBe(true)
    }
    expect(config.checks.map(({ name }) => name).sort()).toEqual([
      'session_sharing_choices_held_dates_array',
      'session_sharing_choices_hidden_block_ids_array',
      'session_sharing_choices_part_chosen',
      'session_sharing_choices_visibility_valid',
    ])
  })
})

describe('events.moved_from_at', () => {
  it('is the start a moved session had before, null for one never moved', () => {
    expect(events.movedFromAt.getSQLType()).toBe('timestamp with time zone')
    expect(events.movedFromAt.notNull).toBe(false)
  })
})

describe('the marks of a session', () => {
  it.each([
    ['sharing_by_hand', events.sharingByHand],
    ['made_beside_moved', events.madeBesideMoved],
  ])('%s is a boolean, null where it is not known', (name, column) => {
    expect(column.name).toBe(name)
    expect(column.getSQLType()).toBe('boolean')
    expect(column.notNull).toBe(false)
    expect(column.hasDefault).toBe(false)
  })
})

describe('event_series.was_imported', () => {
  it('is false unless a write says so, and never null', () => {
    expect(eventSeries.wasImported.getSQLType()).toBe('boolean')
    expect(eventSeries.wasImported.notNull).toBe(true)
    expect(eventSeries.wasImported.default).toBe(false)
  })
})

describe('where a session and its series came from', () => {
  it.each([
    ['import_keys', events.importKeys, 'text[]'],
    ['import_day', events.importDay, 'date'],
    ['import_from', eventSeries.importFrom, 'jsonb'],
    ['import_skips', eventSeries.importSkips, 'text[]'],
  ])('%s is null on a row that names nothing', (name, column, type) => {
    expect(column.name).toBe(name)
    expect(column.getSQLType()).toBe(type)
    expect(column.notNull).toBe(false)
    expect(column.hasDefault).toBe(false)
  })
})
