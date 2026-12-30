import { getTableName, type SQL } from 'drizzle-orm'
import { getTableConfig, PgDialect } from 'drizzle-orm/pg-core'
import * as schema from '@/db/schema'
import { MAX_WEEKLY_TARGET, MIN_WEEKLY_TARGET } from '@/lib/schemas/tracking'
import {
  events,
  checkIns,
  conversations,
  eventSeries,
  calendarPrefs,
  friendships,
  pushSubscriptions,
  seriesMergeEvents,
  seriesMerges,
  userGear,
  users,
} from '@/db/schema'

it('no longer exports the retired activities table (habits slice 2, migration 0028)', () => {
  expect('activities' in schema).toBe(false)
})

it('events and eventSeries no longer carry activityId (migration 0028)', () => {
  expect('activityId' in events).toBe(false)
  expect('activityId' in eventSeries).toBe(false)
})

it('events and eventSeries carry the habit tracking fill fields', () => {
  for (const table of [events, eventSeries]) {
    expect(table.tracked.notNull).toBe(true)
    expect(table.tracked.default).toBe(false)
    expect(table.weeklyTarget.notNull).toBe(false)
  }
})

it('events and eventSeries carry a non-null details list defaulting to empty, and no plan', () => {
  for (const table of [events, eventSeries]) {
    expect(table.details.notNull).toBe(true)
    expect(table.details.default).toEqual([])
    expect('plan' in table).toBe(false)
  }
})

it('events has the independent-original columns', () => {
  expect(events.status).toBeDefined()
  expect(events.fixed).toBeDefined()
  expect('locked' in events).toBe(false)
  expect(events.startAt).toBeDefined()
  expect(events.endAt).toBeDefined()
})

it('events and eventSeries carry a non-null fixed flag defaulting to false', () => {
  for (const table of [events, eventSeries]) {
    expect(table.fixed.notNull).toBe(true)
    expect(table.fixed.default).toBe(false)
  }
})

it('conversations carries the model column', () => {
  expect(conversations.model).toBeDefined()
})

it('eventSeries has the recurrence-rule columns', () => {
  expect(eventSeries.id).toBeDefined()
  expect(eventSeries.userId).toBeDefined()
  expect(eventSeries.title).toBeDefined()
  expect(eventSeries.description).toBeDefined()
  expect(eventSeries.location).toBeDefined()
  expect(eventSeries.color).toBeDefined()
  expect(eventSeries.freq).toBeDefined()
  expect(eventSeries.weekdays).toBeDefined()
  expect(eventSeries.dayOfMonth).toBeDefined()
  expect(eventSeries.nthOrdinal).toBeDefined()
  expect(eventSeries.nthWeekday).toBeDefined()
  expect(eventSeries.month).toBeDefined()
  expect(eventSeries.startMinutes).toBeDefined()
  expect(eventSeries.durationMin).toBeDefined()
  expect(eventSeries.timeZone).toBeDefined()
  expect(eventSeries.until).toBeDefined()
  expect(eventSeries.generatedThrough).toBeDefined()
})

it('events carries the seriesId column', () => {
  expect(events.seriesId).toBeDefined()
})

it('events and eventSeries hold weeklyTarget to the range the write schema allows (#208, migration 0062)', () => {
  const dialect = new PgDialect()
  for (const [table, name] of [
    [events, 'events_weekly_target_range'],
    [eventSeries, 'event_series_weekly_target_range'],
  ] as const) {
    const check = getTableConfig(table).checks.find((c) => c.name === name)
    expect(check?.name).toBe(name)
    expect(dialect.sqlToQuery(check!.value)).toEqual({
      sql: `"${getTableName(table)}"."weekly_target" BETWEEN ${MIN_WEEKLY_TARGET} AND ${MAX_WEEKLY_TARGET}`,
      params: [],
    })
  }
})

it('events carries a visibility column with the enum values and a private default', () => {
  expect(events.visibility).toBeDefined()
  expect(events.visibility.notNull).toBe(true)
  expect(events.visibility.default).toBe('private')
  expect(events.visibility.enumValues).toEqual(['public', 'friends', 'busy', 'private'])
})

it('events is indexed for the per-user start read, the per-series slot reads, the series FK, the due reminder read, the push reminder read and the moved sessions (#373, #599, #659, #657)', () => {
  const indexes = getTableConfig(events).indexes.map((index) => [
    index.config.name,
    index.config.columns.map((column) => ('name' in column ? column.name : null)),
    index.config.unique,
    index.config.where === undefined,
  ])
  expect(indexes).toEqual([
    ['events_user_start_idx', ['user_id', 'start_at'], false, true],
    ['events_user_series_start_idx', ['user_id', 'series_id', 'start_at'], false, true],
    ['events_series_id_idx', ['series_id'], false, true],
    ['events_user_end_idx', ['user_id', 'end_at'], false, true],
    ['events_push_due_idx', ['start_at'], false, false],
    ['events_user_moved_from_idx', ['user_id', 'moved_from_at'], false, false],
  ])
})

it('the moved sessions index holds only sessions a person moved', () => {
  const index = getTableConfig(events).indexes.find(
    (i) => i.config.name === 'events_user_moved_from_idx',
  )
  expect(new PgDialect().sqlToQuery(index?.config.where as SQL)).toMatchObject({
    sql: '"events"."moved_from_at" is not null',
    params: [],
  })
})

it('the push reminder index holds only timed events with a lead, whatever their status', () => {
  const index = getTableConfig(events).indexes.find((i) => i.config.name === 'events_push_due_idx')
  expect(new PgDialect().sqlToQuery(index?.config.where as SQL)).toMatchObject({
    sql: 'not "events"."all_day" and "events"."remind_minutes_before" is not null',
    params: [],
  })
})

it('push_subscriptions is indexed for the per-person device reads and the user FK', () => {
  const indexes = getTableConfig(pushSubscriptions).indexes.map((index) => [
    index.config.name,
    index.config.columns.map((column) => ('name' in column ? column.name : null)),
    index.config.unique,
    index.config.where === undefined,
  ])
  expect(indexes).toEqual([['push_subscriptions_user_id_idx', ['user_id'], false, true]])
})

it('check_ins is indexed for the per-person week read and the series FK (#686)', () => {
  const indexes = getTableConfig(checkIns).indexes.map((index) => [
    index.config.name,
    index.config.columns.map((column) => ('name' in column ? column.name : null)),
    index.config.unique,
    index.config.where === undefined,
  ])
  expect(indexes).toEqual([
    ['check_ins_user_id_occurred_at_idx', ['user_id', 'occurred_at'], false, true],
    ['check_ins_series_id_idx', ['series_id'], false, true],
  ])
})

it('eventSeries carries a visibility column with the enum values and a private default', () => {
  expect(eventSeries.visibility).toBeDefined()
  expect(eventSeries.visibility.notNull).toBe(true)
  expect(eventSeries.visibility.default).toBe('private')
  expect(eventSeries.visibility.enumValues).toEqual(['public', 'friends', 'busy', 'private'])
})

it('calendarPrefs carries a defaultVisibility column with the enum values and a private default', () => {
  expect(calendarPrefs.defaultVisibility).toBeDefined()
  expect(calendarPrefs.defaultVisibility.notNull).toBe(true)
  expect(calendarPrefs.defaultVisibility.default).toBe('private')
  expect(calendarPrefs.defaultVisibility.enumValues).toEqual([
    'public',
    'friends',
    'busy',
    'private',
  ])
})

it('friendships carries the pair, status, and timestamps', () => {
  expect(friendships.requesterId.notNull).toBe(true)
  expect(friendships.addresseeId.notNull).toBe(true)
  expect(friendships.status.notNull).toBe(true)
  expect(friendships.status.default).toBe('pending')
  expect(friendships.status.enumValues).toEqual(['pending', 'accepted'])
  expect(friendships.respondedAt.notNull).toBe(false)
})

it('users carries the nullable rename-limit stamp column', () => {
  expect(users.lastUsernameChangeAt).toBeDefined()
  expect(users.lastUsernameChangeAt.notNull).toBe(false)
})

it('userGear carries the owner, both name forms, its series and a timestamptz stamp', () => {
  expect(getTableName(userGear)).toBe('user_gear')
  expect(userGear.id.primary).toBe(true)
  expect(userGear.id.hasDefault).toBe(true)
  expect(userGear.userId.notNull).toBe(true)
  expect(userGear.name.notNull).toBe(true)
  expect(userGear.nameKey.notNull).toBe(true)
  expect(userGear.nameKey.name).toBe('name_key')
  expect(userGear.createdAt.notNull).toBe(true)
  expect(userGear.createdAt.hasDefault).toBe(true)
  expect(userGear.createdAt.getSQLType()).toBe('timestamp with time zone')
})

it('userGear no longer carries the old group column (#786, migration 0061)', () => {
  expect('activityGroup' in userGear).toBe(false)
  expect(getTableConfig(userGear).columns.map((column) => column.name)).toEqual([
    'id',
    'user_id',
    'name',
    'name_key',
    'series_id',
    'created_at',
  ])
})

it('userGear is unique per user and name key, checks its bounds and cascades with the user', () => {
  const config = getTableConfig(userGear)
  expect(
    config.uniqueConstraints.map((u) => [u.name, u.columns.map((column) => column.name)]),
  ).toEqual([['user_gear_user_name_key_unique', ['user_id', 'name_key']]])
  // The old group's CHECK went with its column (0061).
  expect(config.checks.map((c) => c.name).sort()).toEqual([
    'user_gear_name_key_length',
    'user_gear_name_length',
  ])
  expect(config.foreignKeys).toHaveLength(2)
  const userForeignKey = config.foreignKeys.find(
    (foreignKey) => foreignKey.reference().foreignTable === users,
  )
  expect(userForeignKey?.onDelete).toBe('cascade')
  expect(userForeignKey?.reference().columns.map((column) => column.name)).toEqual(['user_id'])
})

it('eventSeries carries a non-null usesGear flag defaulting to false (#758, migration 0052)', () => {
  expect(eventSeries.usesGear.name).toBe('uses_gear')
  expect(eventSeries.usesGear.getSQLType()).toBe('boolean')
  expect(eventSeries.usesGear.notNull).toBe(true)
  expect(eventSeries.usesGear.default).toBe(false)
})

it('userGear links to a series that nulls out on the series delete, indexed for that FK (#758)', () => {
  expect(userGear.seriesId.name).toBe('series_id')
  expect(userGear.seriesId.getSQLType()).toBe('uuid')
  expect(userGear.seriesId.notNull).toBe(false)
  const config = getTableConfig(userGear)
  const seriesForeignKey = config.foreignKeys.find(
    (foreignKey) => foreignKey.reference().foreignTable === eventSeries,
  )
  expect(seriesForeignKey?.onDelete).toBe('set null')
  expect(seriesForeignKey?.reference().columns.map((column) => column.name)).toEqual(['series_id'])
  expect(seriesForeignKey?.reference().foreignColumns.map((column) => column.name)).toEqual(['id'])
  const indexes = config.indexes.map((index) => [
    index.config.name,
    index.config.columns.map((column) => ('name' in column ? column.name : null)),
    index.config.unique,
    index.config.where === undefined,
  ])
  expect(indexes).toEqual([['user_gear_series_id_idx', ['series_id'], false, true]])
})

// cybond-specs#46 (migration 0055): per-weekday variants and the merge record.
describe('series day variants and merges', () => {
  const foreignKeyOf = (table: Parameters<typeof getTableConfig>[0], column: string) => {
    const key = getTableConfig(table).foreignKeys.find(
      (fk) => fk.reference().columns[0]?.name === column,
    )
    return key && { to: getTableName(key.reference().foreignTable), onDelete: key.onDelete }
  }

  it('eventSeries carries a non-null dayVariants list defaulting to empty, checked as an array', () => {
    expect(eventSeries.dayVariants.name).toBe('day_variants')
    expect(eventSeries.dayVariants.notNull).toBe(true)
    expect(eventSeries.dayVariants.default).toEqual([])
    const checks = getTableConfig(eventSeries).checks.map((c) => c.name)
    expect(checks).toContain('event_series_day_variants_array')
  })

  it('eventSeries carries a non-null slots list defaulting to empty, checked as an array', () => {
    expect(eventSeries.slots.name).toBe('slots')
    expect(eventSeries.slots.notNull).toBe(true)
    expect(eventSeries.slots.default).toEqual([])
    const check = getTableConfig(eventSeries).checks.find(
      (c) => c.name === 'event_series_slots_array',
    )
    expect(new PgDialect().sqlToQuery(check!.value)).toEqual({
      sql: `jsonb_typeof("event_series"."slots") = 'array'`,
      params: [],
    })
  })

  it('events carry the slot they came from, 0 unless another is named', () => {
    expect(events.seriesSlot.name).toBe('series_slot')
    expect(events.seriesSlot.getSQLType()).toBe('smallint')
    expect(events.seriesSlot.notNull).toBe(true)
    expect(events.seriesSlot.default).toBe(0)
  })

  it('eventSeries points mergedIntoId at another series, unlinked when that one goes', () => {
    expect(eventSeries.mergedIntoId.name).toBe('merged_into_id')
    expect(eventSeries.mergedIntoId.notNull).toBe(false)
    expect(foreignKeyOf(eventSeries, 'merged_into_id')).toEqual({
      to: 'event_series',
      onDelete: 'set null',
    })
    const indexes = getTableConfig(eventSeries).indexes.map((i) => i.config.name)
    expect(indexes).toContain('event_series_merged_into_id_idx')
  })

  it('seriesMerges is owned by a user and a target series, both cascading', () => {
    const config = getTableConfig(seriesMerges)
    expect(config.name).toBe('series_merges')
    expect(seriesMerges.id.primary).toBe(true)
    expect(seriesMerges.id.hasDefault).toBe(false)
    expect(foreignKeyOf(seriesMerges, 'user_id')).toEqual({ to: 'users', onDelete: 'cascade' })
    expect(foreignKeyOf(seriesMerges, 'target_series_id')).toEqual({
      to: 'event_series',
      onDelete: 'cascade',
    })
    expect(config.indexes.map((i) => i.config.name).sort()).toEqual([
      'series_merges_target_series_id_idx',
      'series_merges_user_idx',
    ])
  })

  it('seriesMerges keeps the undo state: required flags and sources, optional before and undo', () => {
    for (const column of [
      seriesMerges.userId,
      seriesMerges.targetSeriesId,
      seriesMerges.targetCreated,
      seriesMerges.sources,
      seriesMerges.mergedAt,
    ]) {
      expect(column.notNull).toBe(true)
    }
    for (const column of [
      seriesMerges.targetBefore,
      seriesMerges.targetStampAfter,
      seriesMerges.undoneAt,
    ]) {
      expect(column.notNull).toBe(false)
    }
    expect(seriesMerges.mergedAt.getSQLType()).toBe('timestamp with time zone')
    expect(seriesMerges.undoneAt.getSQLType()).toBe('timestamp with time zone')
    // Naive like event_series.updated_at, which it records.
    expect(seriesMerges.targetStampAfter.getSQLType()).toBe('timestamp')
  })

  it('seriesMergeEvents keys one row per merge and event, cascading from the merge only', () => {
    const config = getTableConfig(seriesMergeEvents)
    expect(config.name).toBe('series_merge_events')
    expect(config.primaryKeys[0]?.columns.map((c) => c.name)).toEqual(['merge_id', 'event_id'])
    expect(config.foreignKeys).toHaveLength(1)
    expect(foreignKeyOf(seriesMergeEvents, 'merge_id')).toEqual({
      to: 'series_merges',
      onDelete: 'cascade',
    })
    expect(seriesMergeEvents.fromSeriesId.notNull).toBe(false)
    expect(seriesMergeEvents.kind.notNull).toBe(true)
    expect(seriesMergeEvents.kind.enumValues).toEqual(['reparented', 'inserted'])
    expect(config.checks.map((c) => c.name)).toEqual(['series_merge_events_kind_valid'])
  })
})
