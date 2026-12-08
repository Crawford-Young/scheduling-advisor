import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { getTableConfig, type PgTable } from 'drizzle-orm/pg-core'
import {
  AGGREGATIONS,
  goalSeriesLinks,
  goalTargets,
  goals,
  MEASURE_DIMENSIONS,
  measureEntries,
  measures,
  SHARE_LEVELS,
  TARGET_KINDS,
  TARGET_WINDOWS,
  users,
} from '@/db/schema'

// cybond-specs#39 slice 1: the whole goals model lands in one additive
// migration (0038), so later slices need no migration.

function column(table: PgTable, name: string) {
  const col = getTableConfig(table).columns.find((c) => c.name === name)
  if (!col) throw new Error(`no column ${name}`)
  return col
}

function checkNames(table: PgTable): string[] {
  return getTableConfig(table).checks.map((c) => c.name)
}

function compositeFk(table: PgTable, columns: readonly string[]) {
  return getTableConfig(table).foreignKeys.find((f) => {
    const ref = f.reference()
    return ref.columns.map((c) => c.name).join(',') === columns.join(',')
  })
}

describe('goal enums', () => {
  it('names every dimension, kind, window, aggregation and share level', () => {
    expect(MEASURE_DIMENSIONS).toEqual(['mass', 'distance', 'duration', 'count', 'free', 'done'])
    expect(TARGET_KINDS).toEqual(['reach', 'change', 'above', 'below', 'range', 'checkpoint'])
    expect(TARGET_WINDOWS).toEqual(['entry', 'day', 'week', 'month'])
    expect(AGGREGATIONS).toEqual(['latest', 'sum', 'avg', 'min', 'max', 'count'])
    expect(SHARE_LEVELS).toEqual(['private', 'progress', 'values'])
  })
})

describe('users unit preferences', () => {
  it('stores mass and distance units as NOT NULL text defaulting to metric', () => {
    const mass = column(users, 'mass_unit')
    const distance = column(users, 'distance_unit')
    expect(mass.notNull).toBe(true)
    expect(mass.default).toBe('kg')
    expect(distance.notNull).toBe(true)
    expect(distance.default).toBe('km')
  })
})

describe('measures', () => {
  const config = getTableConfig(measures)

  it('belongs to a user and is deleted with the account', () => {
    const fk = compositeFk(measures, ['user_id'])
    expect(fk?.reference().foreignTable).toBe(users)
    expect(fk?.onDelete).toBe('cascade')
  })

  it('is unique on (id, user_id) so children can carry a composite FK', () => {
    const unique = config.uniqueConstraints.find((u) => u.name === 'measures_id_user_unique')
    expect(unique?.columns.map((c) => c.name)).toEqual(['id', 'user_id'])
  })

  it('has unique name (case-insensitive) and key indexes per user', () => {
    const names = config.indexes.map((i) => i.config.name)
    expect(names).toContain('measures_user_name_idx')
    expect(names).toContain('measures_user_key_idx')
  })

  it('checks that only free measures carry a free unit', () => {
    expect(checkNames(measures)).toContain('measures_free_unit_iff_free')
  })
})

describe('measure_entries', () => {
  it('stores a canonical double value, a local date and an instant', () => {
    expect(column(measureEntries, 'value').getSQLType()).toBe('double precision')
    expect(column(measureEntries, 'local_date').getSQLType()).toBe('date')
    expect(column(measureEntries, 'local_date').dataType).toBe('string')
    expect(column(measureEntries, 'occurred_at').getSQLType()).toBe('timestamp with time zone')
  })

  it('references its measure by (measure_id, user_id), cascading', () => {
    const fk = compositeFk(measureEntries, ['measure_id', 'user_id'])
    expect(fk?.reference().foreignTable).toBe(measures)
    expect(fk?.onDelete).toBe('cascade')
  })

  it('keeps the value range in SQL and indexes (user, measure, date)', () => {
    expect(checkNames(measureEntries)).toContain('measure_entries_value_range')
    const names = getTableConfig(measureEntries).indexes.map((i) => i.config.name)
    expect(names).toContain('measure_entries_user_measure_date_idx')
    expect(names).toContain('measure_entries_check_in_measure_idx')
  })
})

describe('goals', () => {
  it('is private by default and unique on (id, user_id)', () => {
    expect(column(goals, 'share_level').default).toBe('private')
    expect(column(goals, 'kind').default).toBe('ongoing')
    const unique = getTableConfig(goals).uniqueConstraints.find(
      (u) => u.name === 'goals_id_user_unique',
    )
    expect(unique?.columns.map((c) => c.name)).toEqual(['id', 'user_id'])
  })

  it('checks the milestone date shape', () => {
    expect(checkNames(goals)).toEqual(
      expect.arrayContaining(['goals_milestone_has_date', 'goals_target_after_start']),
    )
  })
})

describe('goal_targets', () => {
  it('references its goal (cascade) and measure (no action) with composite FKs', () => {
    const goalFk = compositeFk(goalTargets, ['goal_id', 'user_id'])
    expect(goalFk?.reference().foreignTable).toBe(goals)
    expect(goalFk?.onDelete).toBe('cascade')
    const measureFk = compositeFk(goalTargets, ['measure_id', 'user_id'])
    expect(measureFk?.reference().foreignTable).toBe(measures)
    expect(measureFk?.onDelete).toBe('no action')
  })

  it('defers the measure FK to commit in the migration SQL (drizzle cannot say it)', () => {
    const sqlText = readFileSync(resolve(process.cwd(), 'src/db/migrations/0038_goals.sql'), 'utf8')
    const line = sqlText.split('\n').find((l) => l.includes('"goal_targets_measure_user_fk"'))
    expect(line).toContain('ON DELETE no action ON UPDATE no action DEFERRABLE INITIALLY DEFERRED;')
  })

  it('checks every target shape', () => {
    expect(checkNames(goalTargets)).toEqual(
      expect.arrayContaining([
        'gt_range_shape',
        'gt_comparator_shape',
        'gt_change_shape',
        'gt_checkpoint_due',
        'gt_dates_ordered',
        'gt_entry_maintain',
      ]),
    )
  })
})

describe('goal_series_links', () => {
  it('is keyed by (goal_id, series_id) and cascades with its goal', () => {
    const config = getTableConfig(goalSeriesLinks)
    expect(config.primaryKeys[0]?.columns.map((c) => c.name)).toEqual(['goal_id', 'series_id'])
    const goalFk = compositeFk(goalSeriesLinks, ['goal_id', 'user_id'])
    expect(goalFk?.reference().foreignTable).toBe(goals)
    expect(goalFk?.onDelete).toBe('cascade')
  })
})
