// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as SeriesKeep from '@/server/core/series-keep'

// "Every <Weekday>" (cybond-specs#46): one occurrence's edit applied to its
// weekday alone, written as that weekday's variant. The core runs over a real
// drizzle query builder on the pg-proxy driver, as in
// src/server/core/series.sql.test.ts; `respond` plays the database, so each
// case reads back the exact SQL and bindings that would reach Postgres.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

/** Where a batch begins in the recorded calls. */
const BATCH = vi.hoisted(() => '-- batch')

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
  failBatch: false,
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
// Plans edited by hand are edited-plans.test.ts's and the real-Postgres tests'.
// Whether a rebuild replaces sessions that share less, or were set by hand, is asked
// in real Postgres (tests/integration/session-sharing-by-hand.pg.test.ts): none here.
vi.mock('@/server/core/series-keep', async (original) => ({
  ...(await original<typeof SeriesKeep>()),
  anySession: async () => false,
}))
vi.mock('@/server/core/edited-plans', () => ({
  reachingOwnPlans: async (_current: unknown, _removed: unknown, window: unknown) => window,
  carryEditedPlans: async ({ planned }: { planned: unknown }) => ({ rows: planned, held: [] }),
}))
vi.mock('@/server/generation', () => ({ planSeriesGeneration: vi.fn() }))
vi.mock('@/server/sharing-defaults', () => ({ resolveSharingFor: vi.fn() }))
vi.mock('@/server/google-import/skip-slots', async () => {
  const { sql } = await import('drizzle-orm')
  return {
    importedSkipSlots: vi.fn(async () => new Map()),
    importedFixedRows: vi.fn(async () => []),
    importedAllDaySpans: vi.fn(async () => new Map()),
    linkedStartsAfter: vi.fn(async () => new Set()),
    notLinked: () => sql.raw('not linked'),
    linked: () => sql.raw('linked'),
  }
})
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    const call = { sql, params }
    proxy.calls.push(call)
    return { rows: proxy.respond(call) }
  })
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    proxy.calls.push({ sql: BATCH, params: [] })
    if (proxy.failBatch) throw new TypeError('the batch failed')
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

import { getTableColumns, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { revalidatePath } from 'next/cache'
import { eventSeries } from '@/db/schema'
import { logger } from '@/lib/logger'
import { MAX_TITLE_LENGTH } from '@/lib/schemas/event'
import {
  NOT_ON_SERIES_DAY,
  SERIES_DAY_CROSSING_ERROR,
  SERIES_DAY_FREQ_ERROR,
  SERIES_EDIT_FAILED,
} from '@/lib/schemas/event-bulk'
import { SERIES_MERGED } from '@/lib/refusals'
import { TIME_CHANGED_ELSEWHERE } from '@/lib/time-changed'
import { SERIES_FIXED } from '@/server/core/series'
import {
  FIXED_EVENT_ERROR,
  NOT_FOUND,
  NOT_IN_SERIES,
  NO_TIME,
  updateSeriesDayFor,
} from '@/server/core/series-edit'
import { resolveGenerationWindow } from '@/lib/series-generation'
import { planSeriesGeneration } from '@/server/generation'
import { zoneClock } from '@/server/zone-clock'

const USER = 'user-a'
const SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const EVENT = '22222222-2222-4222-8222-bbbbbbbbbbbb'
const NOW = new Date('2026-01-05T09:30:00.000Z')
/** A start on a zone's clock, as sent, and the offsets and instants bound for it. */
const ON_CLOCK =
  '(("events"."start_at" at time zone \'UTC\') + (?::int[])[width_bucket("events"."start_at", ?::timestamptz[])] * interval \'1 second\')'
const clockParams = (zone: string): unknown[] =>
  new PgDialect().sqlToQuery(zoneClock(zone)(sql``)).params
const STAMP = '2026-01-01 00:00:00+00'
const ZONE = 'Europe/Berlin'
const MONDAY = 1
/** Monday 12 January 2026, 09:00 to 09:30 in Berlin (UTC+1). */
const MONDAY_START = '2026-01-12T08:00:00.000Z'
const MONDAY_END = '2026-01-12T08:30:00.000Z'
const PLANNED_MARK = new Date('2026-03-02T00:00:00.000Z')
/** Every row's length: the series' 30 minutes. */
const SLOT_MS = 30 * 60_000

const MONOTONIC_STAMP =
  '"updated_at" = greatest(now() at time zone \'utc\', "event_series"."updated_at" + interval \'1 millisecond\')'
const OWN_SERIES_ROW = '("event_series"."id" = ? and "event_series"."user_id" = ?)'
/** The series row still holds the rule it was read with (#851): `seriesAnswer`'s. */
const RULE_AS_READ = [
  '("event_series"."freq" = ? and "event_series"."weekdays" = ?',
  ' and "event_series"."day_of_month" is null and "event_series"."nth_ordinal" is null',
  ' and "event_series"."nth_weekday" is null and "event_series"."month" is null',
  ' and "event_series"."start_minutes" = ? and "event_series"."duration_min" = ?',
  ' and "event_series"."time_zone" = ? and "event_series"."until" is null',
  ' and "event_series"."day_variants" = ? and "event_series"."slots" = ?)',
].join('')
const RULE_AS_READ_PARAMS = ['weekly', '[1,3]', 540, 30, ZONE, '[]', '[]']
/** The batch's commit point (#851): fails it when another transaction wrote the series row. */
const RULE_WRITE_HELD = `select 1 / ("event_series".xmin = pg_current_xact_id()::xid)::int from "event_series" where ${OWN_SERIES_ROW}`
const ON_WEEKDAY = `extract(dow from ${ON_CLOCK}) = ?`
/** The rows of the edited time of that weekday (cybond-specs#58). */
const IN_SLOTS = '"events"."series_slot" in (?)'
/** The rows moved by hand from that weekday, and those of it: less any moved there from another. */
const CAME_FROM = `coalesce(extract(dow from ${ON_CLOCK.replaceAll('"start_at"', '"moved_from_at"')}) = ?, false)`
const OF_WEEKDAY = `(${ON_WEEKDAY} and ("events"."moved_from_at" is null or ${CAME_FROM}))`
const OF_WEEKDAY_SLOTS = `(${OF_WEEKDAY} and ${IN_SLOTS})`
const OF_WEEKDAY_SLOT = `(${OF_WEEKDAY} and "events"."series_slot" = ?)`
const OF_MONDAY_PARAMS = [...clockParams(ZONE), MONDAY, ...clockParams(ZONE), MONDAY]
/** The edited row, or a future pending row on its weekday in the series' zone. */
const DAY_TARGETS = [
  '("events"."user_id" = ? and "events"."series_id" = ? and ("events"."id" = ?',
  ` or ("events"."status" = ? and "events"."start_at" > ? and ${OF_WEEKDAY_SLOT})))`,
].join('')
const DAY_TARGET_PARAMS = [
  USER,
  SERIES,
  EVENT,
  'pending',
  NOW.toISOString(),
  ...OF_MONDAY_PARAMS,
  0,
]

/** A start the save gives a session, while that is on the local day it was read on. */
const START_ON_ITS_DAY = [
  `?::timestamptz + interval '0' * (1 / (floor((extract(epoch from "events"."start_at")`,
  ' + coalesce((?::int[])[width_bucket("events"."start_at", ?::timestamptz[])],',
  ' 1 / ("events"."start_at" is null)::int)) / ?::int)::int is not distinct from ?::int)::int)',
].join('')
const DAY_MS = 86_400_000
/** What a move of the edited row binds first: its start, held to 12 January by Berlin's offsets, and its end. */
const movedTo = ({ startAt, endAt }: { startAt: string; endAt: string }): unknown[] => [
  startAt,
  '{3600,7200}',
  expect.stringMatching(/^\{2026-01-04T08:30:00\.000Z,2026-03-29T01:00:00\.000Z,[^,]+\}$/),
  DAY_MS / 1000,
  Date.parse('2026-01-12T00:00:00.000Z') / DAY_MS,
  endAt,
]
/** The two statements a save sends round its occurrence writes when it gives a title. */
const TITLES_STOOD = /^select length\(set_config\(\?, coalesce\(jsonb_agg\(/
const TITLES_TIGHTENED =
  /^update "events" set "visibility" = case when .* from \(select "events"\."id", max\(/

function shape(sql: string): string {
  return sql.replaceAll(/\$\d+/g, '?')
}

/** One `event_series` row as the driver answers it: a value per column, in column order. */
function seriesAnswer(overrides: Record<string, unknown> = {}): unknown[][] {
  const row: Record<string, unknown> = {
    id: SERIES,
    userId: USER,
    title: 'Gym',
    description: 'Warm up first',
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    fixed: false,
    details: [],
    freq: 'weekly',
    weekdays: [1, 3],
    startMinutes: 540,
    durationMin: 30,
    timeZone: ZONE,
    dayVariants: [],
    slots: [],
    generatedThrough: '2026-02-28 00:00:00+00',
    createdAt: STAMP,
    updatedAt: STAMP,
    ...overrides,
  }
  return [Object.keys(getTableColumns(eventSeries)).map((column) => row[column] ?? null)]
}

interface Stored {
  readonly event?: Record<string, unknown> | null
  readonly series?: Record<string, unknown> | null
  readonly seriesWritten?: boolean
  /** The sessions a rebuild reads first, beside the edited one. */
  readonly upcoming?: readonly Upcoming[]
}

/** A session a weekday's rebuild reads, pending and of slot 0 unless said. */
interface Upcoming {
  readonly id: string
  readonly startAt: string | null
  readonly movedFromAt?: string
  readonly slot?: number
  readonly status?: string
  readonly checkedIn?: boolean
  /** Whether nothing keeps it (`removable`). */
  readonly goes?: boolean
}

/** Plays the edited event, its series, the upcoming rows and their writes. */
function storedAs({ event = {}, series = {}, seriesWritten = true, upcoming = [] }: Stored = {}) {
  return ({ sql }: Call): unknown[][] => {
    if (sql.startsWith('select') && sql.includes('"all_day"') && !sql.includes(' limit ')) {
      return upcoming.map(({ id, startAt, movedFromAt, slot, status, checkedIn, goes }) => [
        id,
        startAt,
        startAt && new Date(Date.parse(startAt) + SLOT_MS).toISOString(),
        false,
        movedFromAt ?? null,
        slot ?? 0,
        status ?? 'pending',
        checkedIn ?? false,
        goes ?? true,
      ])
    }
    if (sql.startsWith('select') && sql.includes('from "events"')) {
      if (event === null) return []
      const row = {
        seriesId: SERIES,
        startAt: MONDAY_START,
        endAt: MONDAY_END,
        allDay: false,
        fixed: false,
        seriesSlot: 0,
      }
      const { seriesId, startAt, endAt, allDay, fixed, seriesSlot } = { ...row, ...event }
      return [[seriesId, startAt, endAt, allDay, fixed, seriesSlot]]
    }
    if (sql.startsWith('select') && sql.includes('from "event_series"')) {
      return series === null ? [] : seriesAnswer(series)
    }
    if (sql.startsWith('update "event_series"')) {
      if (!seriesWritten) return []
      return sql.endsWith('returning "id"') ? [[SERIES]] : seriesAnswer(series ?? {})
    }
    if (sql.startsWith('update "events"')) return [[EVENT]]
    return []
  }
}

function sent(): string[] {
  return proxy.calls.map((call) => shape(call.sql))
}

function seriesWrite(): Call {
  const write = proxy.calls.find((call) => call.sql.startsWith('update "event_series"'))
  if (!write) throw new Error('no series write')
  return write
}

/** The variants the series write stores, parsed from its jsonb binding. */
function writtenVariants(): unknown {
  const json = seriesWrite().params.find(
    (param) => typeof param === 'string' && param.startsWith('['),
  )
  return JSON.parse(json as string)
}

/** The rebuild's first read: the weekday's sessions, and those moved off it. */
function read(): Call {
  const found = proxy.calls.find(
    ({ sql }) => sql.startsWith('select') && sql.includes('"all_day"') && !sql.includes(' limit '),
  )
  if (!found) throw new Error('no upcoming read')
  return found
}

function writes(): Call[] {
  return proxy.calls.filter((call) => /^(update|delete|insert)/.test(call.sql))
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers({ now: NOW })
  proxy.calls.length = 0
  proxy.failBatch = false
  proxy.respond = storedAs()
  vi.mocked(planSeriesGeneration).mockResolvedValue({ rows: [], generatedThrough: PLANNED_MARK })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('updateSeriesDayFor: a fill-only change', () => {
  it('is one batch: the series row first, then the weekday’s future pending rows and the edited one', async () => {
    const result = await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    const statements = sent()
    expect(statements).toHaveLength(8)
    expect(statements[0]).toMatch(
      /^select .* from "events" where \("events"\."id" = \? and "events"\."user_id" = \?\)/,
    )
    expect(proxy.calls[0]!.params).toEqual([EVENT, USER, 1])
    expect(statements[1]).toMatch(new RegExp(`^select .* from "event_series" where `))
    expect(statements[2]).toBe(BATCH)
    expect(statements[3]).toBe(
      `update "event_series" set ${MONOTONIC_STAMP}, "day_variants" = ? where (${OWN_SERIES_ROW} and ${RULE_AS_READ}) returning "id"`,
    )
    expect(proxy.calls[3]!.params.slice(1)).toEqual([SERIES, USER, ...RULE_AS_READ_PARAMS])
    // Before the fill: a rule changed since the read fails the batch here.
    expect(statements[4]).toBe(RULE_WRITE_HELD)
    expect(proxy.calls[4]!.params).toEqual([SERIES, USER])
    // A new title: how the sessions stood, then after the fill what holds it to them.
    expect(statements[5]).toMatch(TITLES_STOOD)
    expect(statements[6]).toBe(
      `update "events" set "title" = ?, "updated_at" = ? where ${DAY_TARGETS} returning "id"`,
    )
    expect(statements[7]).toMatch(TITLES_TIGHTENED)
    expect(proxy.calls[6]!.params).toEqual(['Legs', NOW.toISOString(), ...DAY_TARGET_PARAMS])
    expect(writtenVariants()).toEqual([{ weekday: MONDAY, title: 'Legs' }])
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
    expect(revalidatePath).toHaveBeenCalledWith('/events')
    expect(planSeriesGeneration).not.toHaveBeenCalled()
  })

  it('sets the description, null included, and leaves the title alone', async () => {
    await updateSeriesDayFor(USER, { eventId: EVENT, description: null })

    // No new title: the series row and the fill alone.
    expect(writes()).toHaveLength(2)
    expect(sent().filter((sql) => TITLES_STOOD.test(sql))).toEqual([])
    const occurrences = writes()[1]!
    expect(shape(occurrences.sql)).toMatch(
      /^update "events" set "description" = \?, "updated_at" = \? where /,
    )
    expect(occurrences.params[0]).toBeNull()
    expect(writtenVariants()).toEqual([{ weekday: MONDAY, description: null }])
  })

  it('merges into the weekday’s stored variant and keeps the other weekdays’ in order', async () => {
    proxy.respond = storedAs({
      series: {
        weekdays: [0, 1, 3],
        dayVariants: [
          { weekday: 0, title: 'Long walk' },
          { weekday: 1, startMinutes: 420 },
          { weekday: 3, title: 'Swim' },
        ],
      },
    })

    await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs', description: 'Squats' })

    expect(writtenVariants()).toEqual([
      { weekday: 0, title: 'Long walk' },
      { weekday: 1, startMinutes: 420, title: 'Legs', description: 'Squats' },
      { weekday: 3, title: 'Swim' },
    ])
  })

  it('adds a new weekday’s variant in weekday order, Sunday first', async () => {
    proxy.respond = storedAs({
      series: {
        weekdays: [0, 1, 3],
        dayVariants: [
          { weekday: 0, title: 'A' },
          { weekday: 3, title: 'B' },
        ],
      },
    })

    await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })

    expect(writtenVariants()).toEqual([
      { weekday: 0, title: 'A' },
      { weekday: MONDAY, title: 'Legs' },
      { weekday: 3, title: 'B' },
    ])
  })

  it('a value the series already has is not a variant: the weekday follows the series again', async () => {
    proxy.respond = storedAs({
      series: {
        dayVariants: [
          { weekday: 1, title: 'Legs', description: 'Squats' },
          { weekday: 3, title: 'Swim' },
        ],
      },
    })

    await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Gym', description: 'Warm up first' })

    expect(writtenVariants()).toEqual([{ weekday: 3, title: 'Swim' }])
    expect(writes()[1]!.params.slice(0, 2)).toEqual(['Gym', 'Warm up first'])
  })

  it('a null description on a series with none is no variant either', async () => {
    proxy.respond = storedAs({ series: { description: null } })

    await updateSeriesDayFor(USER, { eventId: EVENT, description: null })

    expect(writtenVariants()).toEqual([])
  })

  it('reads the weekday on the series’ wall clock: Monday evening in Los Angeles is Tuesday in UTC', async () => {
    proxy.respond = storedAs({
      event: { startAt: '2026-01-13T03:00:00.000Z', endAt: '2026-01-13T03:30:00.000Z' },
      series: { timeZone: 'America/Los_Angeles' },
    })

    const result = await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    expect(writes()[1]!.params.slice(-4)).toEqual([
      ...clockParams('America/Los_Angeles'),
      MONDAY,
      0,
    ])
  })

  it('a series with no zone is read in UTC', async () => {
    proxy.respond = storedAs({ series: { timeZone: null } })

    await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })

    expect(writes()[1]!.params.slice(-4)).toEqual([...clockParams('UTC'), MONDAY, 0])
  })

  it('a daily series takes a variant for any weekday', async () => {
    proxy.respond = storedAs({ series: { freq: 'daily', weekdays: null } })

    const result = await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })

    expect(result).toEqual({ data: { weekday: MONDAY } })
  })

  it('a fixed event and a fixed series still take a new title: a fill moves nothing', async () => {
    proxy.respond = storedAs({ event: { fixed: true }, series: { fixed: true } })

    const result = await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })

    expect(result).toEqual({ data: { weekday: MONDAY } })
  })

  it('the same times as stored are no time change', async () => {
    await updateSeriesDayFor(USER, {
      eventId: EVENT,
      title: 'Legs',
      startAt: MONDAY_START,
      endAt: MONDAY_END,
    })

    expect(planSeriesGeneration).not.toHaveBeenCalled()
    // The series row, the fill, and what holds the new title to its days.
    expect(writes()).toHaveLength(3)
    expect(shape(writes()[2]!.sql)).toMatch(TITLES_TIGHTENED)
  })

  it('the same times as stored and nothing else change nothing: no write', async () => {
    const result = await updateSeriesDayFor(USER, {
      eventId: EVENT,
      startAt: MONDAY_START,
      endAt: MONDAY_END,
    })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    expect(writes()).toEqual([])
    expect(planSeriesGeneration).not.toHaveBeenCalled()
  })

  it('a series gone since the read is Not found', async () => {
    proxy.respond = storedAs({ seriesWritten: false })

    expect(await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })).toEqual({
      error: NOT_FOUND,
    })
  })

  it('a batch that throws changed nothing: logged by the error’s class name', async () => {
    proxy.failBatch = true

    const result = await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })

    expect(result).toEqual({ error: SERIES_EDIT_FAILED })
    expect(logger.error).toHaveBeenCalledWith(
      { userId: USER, seriesId: SERIES, errorName: 'TypeError', ruleChanged: false },
      'Series day update failed',
    )
  })
})

describe('updateSeriesDayFor: refusals', () => {
  it('validates the input itself: a malformed payload reads nothing', async () => {
    const result = await updateSeriesDayFor(USER, { eventId: 'nope', title: 'Legs' })

    expect(result).toHaveProperty('error')
    expect(proxy.calls).toEqual([])
  })

  it.each([
    ['nothing to change', { eventId: EVENT }],
    ['a start without an end', { eventId: EVENT, startAt: MONDAY_START }],
    ['an end before the start', { eventId: EVENT, startAt: MONDAY_END, endAt: MONDAY_START }],
    ['an unknown key', { eventId: EVENT, title: 'Legs', userId: 'user-b' }],
    ['a title past the cap (#423)', { eventId: EVENT, title: 'a'.repeat(MAX_TITLE_LENGTH + 1) }],
    [
      'a wall-clock slot without a time',
      { eventId: EVENT, title: 'Legs', wallClockSlot: { startMinutes: 150, durationMin: 30 } },
    ],
  ])('refuses %s', async (_case, input) => {
    expect(await updateSeriesDayFor(USER, input)).toHaveProperty('error')
    expect(proxy.calls).toEqual([])
  })

  it('an event the user does not own is Not found', async () => {
    proxy.respond = storedAs({ event: null })

    expect(await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })).toEqual({
      error: NOT_FOUND,
    })
    expect(writes()).toEqual([])
  })

  it('an event in no series', async () => {
    proxy.respond = storedAs({ event: { seriesId: null } })

    expect(await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })).toEqual({
      error: NOT_IN_SERIES,
    })
  })

  it('a series the user does not own is Not found', async () => {
    proxy.respond = storedAs({ series: null })

    expect(await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })).toEqual({
      error: NOT_FOUND,
    })
    // The read's own two columns ask after the series' sessions, its condition after the series.
    expect(proxy.calls[1]!.params).toEqual([SERIES, USER, SERIES, USER, 0, SERIES, USER, 1])
  })

  // cybond-specs#57: every change goes to the series it was merged into.
  it('a series merged into another, and writes nothing', async () => {
    proxy.respond = storedAs({ series: { mergedIntoId: 'merged-series' } })

    expect(await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })).toEqual({
      error: SERIES_MERGED,
    })
    expect(writes()).toEqual([])
  })

  it.each(['monthly', 'yearly'])('a %s series, which has no weekdays', async (freq) => {
    proxy.respond = storedAs({ series: { freq, weekdays: null } })

    expect(await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })).toEqual({
      error: SERIES_DAY_FREQ_ERROR,
    })
    expect(writes()).toEqual([])
  })

  it('an event with no time has no weekday', async () => {
    proxy.respond = storedAs({ event: { startAt: null, endAt: null } })

    expect(await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })).toEqual({
      error: NO_TIME,
    })
  })

  it('an event moved on its own to a day the series does not repeat on', async () => {
    proxy.respond = storedAs({ series: { weekdays: [3, 5] } })

    expect(await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs' })).toEqual({
      error: NOT_ON_SERIES_DAY,
    })
    expect(writes()).toEqual([])
  })
})

describe('updateSeriesDayFor: a time change', () => {
  /** Monday 10:00 to 10:30 in Berlin. */
  const MOVED = { startAt: '2026-01-12T09:00:00.000Z', endAt: '2026-01-12T09:30:00.000Z' }

  describe('with the time the form saw', () => {
    const SEEN = { startAt: MONDAY_START, endAt: MONDAY_END, allDay: false }

    it('saves over that same time', async () => {
      const result = await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED, timeSeen: SEEN })

      expect(result).toEqual({ data: { weekday: MONDAY } })
      expect(writtenVariants()).toEqual([{ weekday: MONDAY, startMinutes: 600 }])
    })

    it('writes nothing and names the stored time when that is another', async () => {
      const stored = { startAt: '2026-01-13T08:00:00.000Z', endAt: '2026-01-13T08:30:00.000Z' }
      proxy.respond = storedAs({ event: { ...stored, fixed: true } })

      const result = await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED, timeSeen: SEEN })

      expect(result).toEqual({
        error: TIME_CHANGED_ELSEWHERE,
        current: { ...stored, allDay: false },
      })
      expect(proxy.calls).toHaveLength(1)
    })
  })

  it('stores the weekday’s new start and rebuilds that weekday alone', async () => {
    const result = await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    expect(writtenVariants()).toEqual([{ weekday: MONDAY, startMinutes: 600 }])
    expect(planSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ dayVariants: [{ weekday: MONDAY, startMinutes: 600 }] }),
      NOW,
      expect.anything(),
      expect.objectContaining({ onlyWeekday: MONDAY }),
    )
    const deleted = writes().find((call) => call.sql.startsWith('delete'))!
    expect(shape(deleted.sql)).toContain(`and ${OF_WEEKDAY_SLOTS}`)
    expect(deleted.params.slice(-8)).toEqual([...OF_MONDAY_PARAMS, 0, EVENT])
    expect(revalidatePath).toHaveBeenCalledWith('/calendar')
  })

  it('locks the upcoming rows of every weekday in id order before it removes that weekday’s', async () => {
    vi.mocked(planSeriesGeneration).mockResolvedValue({
      rows: [{ userId: USER, title: 'Gym', startAt: new Date('2026-01-19T09:00:00.000Z') }],
      generatedThrough: PLANNED_MARK,
    })

    await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

    const checks = proxy.calls.filter((call) => call.sql.startsWith('select 1 / (count(*)'))
    // The sessions moved off the weekday are compared first, in the same order.
    expect(checks).toHaveLength(2)
    expect(shape(checks[0]!.sql)).toMatch(/ order by "events"\."id" asc for update\) "standing"$/)
    const check = checks[1]!
    const [columns, locked] = shape(check.sql).split(' from "events" where ')
    // Every row counts whose day has a planned one, read on the row as locked, not
    // in the WHERE that picks them.
    expect(columns).toContain(
      ` -> to_char(${ON_CLOCK}, 'FMYYYY-FMMM-FMDD') is not null else false end) as "changed"`,
    )
    expect(columns).not.toContain(IN_SLOTS)
    expect(locked).not.toContain('extract(dow')
    expect(locked).toMatch(/ order by "events"\."id" asc for update\) "standing"$/)
    const deleted = writes().find((call) => call.sql.startsWith('delete'))!
    expect(shape(deleted.sql)).toContain(`and ${OF_WEEKDAY_SLOTS}`)
  })

  it('a new length is the wall-clock minutes from the new start', async () => {
    await updateSeriesDayFor(USER, {
      eventId: EVENT,
      startAt: MONDAY_START,
      endAt: '2026-01-12T09:15:00.000Z',
    })

    expect(writtenVariants()).toEqual([{ weekday: MONDAY, durationMin: 75 }])
    expect(planSeriesGeneration).toHaveBeenCalled()
  })

  it('moving back to the series’ own time drops the weekday’s time from its variant', async () => {
    proxy.respond = storedAs({
      series: { dayVariants: [{ weekday: 1, title: 'Legs', startMinutes: 600, durationMin: 45 }] },
      event: { startAt: MOVED.startAt, endAt: '2026-01-12T09:45:00.000Z' },
    })

    await updateSeriesDayFor(USER, { eventId: EVENT, startAt: MONDAY_START, endAt: MONDAY_END })

    expect(writtenVariants()).toEqual([{ weekday: MONDAY, title: 'Legs' }])
  })

  it('with a title too, the writes end by giving the weekday’s kept rows the title, then holding it to its days', async () => {
    await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs', ...MOVED })

    expect(writtenVariants()).toEqual([{ weekday: MONDAY, title: 'Legs', startMinutes: 600 }])
    expect(shape(writes().at(-1)!.sql)).toMatch(TITLES_TIGHTENED)
    const last = writes().at(-2)!
    expect(shape(last.sql)).toBe(
      [
        'update "events" set "title" = ?, "updated_at" = ? where (("events"."series_id" = ?',
        ' and "events"."user_id" = ? and "events"."status" = ? and "events"."start_at" > ?)',
        ` and ${OF_WEEKDAY_SLOT})`,
      ].join(''),
    )
    expect(last.params).toEqual([
      'Legs',
      NOW.toISOString(),
      SERIES,
      USER,
      'pending',
      NOW.toISOString(),
      ...OF_MONDAY_PARAMS,
      0,
    ])
  })

  describe('a time typed in a spring-forward gap (#616)', () => {
    /** Sunday 29 March 2026: Berlin's clocks skip from 02:00 to 03:00. */
    const GAP_SUNDAY = { startAt: '2026-03-29T01:00:00.000Z', endAt: '2026-03-29T01:30:00.000Z' }
    /** 02:30 for 30 minutes, the slot typed, which generation places at 03:00. */
    const TYPED_SLOT = { startMinutes: 150, durationMin: 30 }

    it('stores the typed slot, not the instant’s wall clock', async () => {
      proxy.respond = storedAs({
        event: { startAt: '2026-03-29T07:00:00.000Z', endAt: '2026-03-29T07:30:00.000Z' },
        series: { weekdays: [0, 1, 3] },
      })

      const result = await updateSeriesDayFor(USER, {
        eventId: EVENT,
        ...GAP_SUNDAY,
        wallClockSlot: TYPED_SLOT,
      })

      expect(result).toEqual({ data: { weekday: 0 } })
      expect(writtenVariants()).toEqual([{ weekday: 0, startMinutes: 150 }])
      expect(planSeriesGeneration).toHaveBeenCalled()
    })

    it('is a change though the instants are the stored ones', async () => {
      proxy.respond = storedAs({
        event: GAP_SUNDAY,
        series: { weekdays: [0, 1, 3], dayVariants: [{ weekday: 0, startMinutes: 180 }] },
      })

      await updateSeriesDayFor(USER, {
        eventId: EVENT,
        ...GAP_SUNDAY,
        wallClockSlot: { startMinutes: 150, durationMin: 45 },
      })

      expect(writtenVariants()).toEqual([{ weekday: 0, startMinutes: 150, durationMin: 45 }])
      expect(planSeriesGeneration).toHaveBeenCalled()
    })

    it('a slot the instant does not stand for is ignored: the instant’s wall clock is stored', async () => {
      await updateSeriesDayFor(USER, {
        eventId: EVENT,
        ...MOVED,
        wallClockSlot: TYPED_SLOT,
      })

      expect(writtenVariants()).toEqual([{ weekday: MONDAY, startMinutes: 600 }])
    })
  })

  it('refuses a move to another weekday, and writes nothing', async () => {
    const result = await updateSeriesDayFor(USER, {
      eventId: EVENT,
      startAt: '2026-01-13T08:00:00.000Z',
      endAt: '2026-01-13T08:30:00.000Z',
    })

    expect(result).toEqual({ error: SERIES_DAY_CROSSING_ERROR })
    expect(writes()).toEqual([])
  })

  it.each([
    ['a week later', '2026-01-19T09:00:00.000Z'],
    ['a week earlier', '2026-01-05T09:00:00.000Z'],
  ])(
    'refuses a move to the same weekday %s: the start keeps its date, and nothing is written',
    async (_, startAt) => {
      const result = await updateSeriesDayFor(USER, {
        eventId: EVENT,
        startAt,
        endAt: new Date(Date.parse(startAt) + SLOT_MS).toISOString(),
      })

      expect(result).toEqual({ error: SERIES_DAY_CROSSING_ERROR })
      expect(writes()).toEqual([])
    },
  )

  it('refuses a move to another weekday on the series’ wall clock, though UTC keeps the day', async () => {
    // Monday 23:30 UTC is Tuesday 00:30 in Berlin.
    const result = await updateSeriesDayFor(USER, {
      eventId: EVENT,
      startAt: '2026-01-12T23:30:00.000Z',
      endAt: '2026-01-12T23:45:00.000Z',
    })

    expect(result).toEqual({ error: SERIES_DAY_CROSSING_ERROR })
  })

  it('refuses to move a fixed event without allowFixed', async () => {
    proxy.respond = storedAs({ event: { fixed: true } })

    expect(await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })).toEqual({
      error: FIXED_EVENT_ERROR,
    })
    expect(writes()).toEqual([])
  })

  it('refuses a fixed series without allowFixed', async () => {
    proxy.respond = storedAs({ series: { fixed: true } })

    expect(await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })).toEqual({
      error: SERIES_FIXED,
    })
    expect(writes()).toEqual([])
  })

  it('with allowFixed, a fixed series’ weekday is rebuilt, its fixed rows with it', async () => {
    proxy.respond = storedAs({ event: { fixed: true }, series: { fixed: true } })

    const result = await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED, allowFixed: true })

    expect(result).toEqual({ data: { weekday: MONDAY } })
    const deleted = writes().find((call) => call.sql.startsWith('delete'))!
    expect(shape(deleted.sql)).not.toContain('"events"."fixed" = ?')
  })

  describe('the edited row always moves (cybond-specs#46)', () => {
    /** The rows the plan answers: the edited row's Monday and the next, at 10:00 Berlin. */
    const PLANNED_ROWS = ['2026-01-12T09:00:00.000Z', '2026-01-19T09:00:00.000Z'].map((at) => ({
      userId: USER,
      seriesId: SERIES,
      title: 'Gym',
      startAt: new Date(at),
      endAt: new Date(Date.parse(at) + SLOT_MS),
    }))
    /** The edited row's own UPDATE: its new times, the reminder re-armed if the start changed, then the fill. */
    const EDITED_UPDATE = [
      'update "events" set "title" = ?, "start_at" = ?, "end_at" = ?, "reminder_sent_at" =',
      ' case when "events"."start_at" is distinct from ? then null else "events"."reminder_sent_at" end,',
      ' "updated_at" = ?, "moved_from_at" = case when ("events"."status" = ? and "events"."start_at" > ?',
      ' and not exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id"))',
      ' then null else "events"."moved_from_at" end',
      ' where ("events"."id" = ? and "events"."user_id" = ?',
      ' and "events"."series_id" = ?)',
    ].join('')

    beforeEach(() => {
      vi.mocked(planSeriesGeneration).mockResolvedValue({
        rows: PLANNED_ROWS,
        generatedThrough: PLANNED_MARK,
      })
    })

    const planOptions = () => vi.mocked(planSeriesGeneration).mock.calls.map(([, , , o]) => o!)
    const deleted = () => writes().find((call) => call.sql.startsWith('delete'))!

    it('removes the rows of that weekday alone, less the edited one and any moved there', async () => {
      await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

      expect(shape(deleted().sql)).toContain(`and ${OF_WEEKDAY_SLOTS} and "events"."id" <> ?)`)
      expect(deleted().params.slice(-8)).toEqual([...OF_MONDAY_PARAMS, 0, EVENT])
      // Read first: the sessions on the weekday, and those moved from it.
      expect(shape(read().sql)).toContain(`and (${ON_WEEKDAY} or ${CAME_FROM})) order by`)
    })

    it('rebuilds that weekday alone when the edited row was moved within it', async () => {
      // Monday 14:00 Berlin, with nothing to tell where it came from.
      const startAt = '2026-01-12T13:00:00.000Z'
      proxy.respond = storedAs({
        event: { startAt, endAt: '2026-01-12T13:30:00.000Z' },
        upcoming: [{ id: EVENT, startAt }],
      })

      await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

      expect(shape(deleted().sql)).toContain(ON_WEEKDAY)
      expect(planOptions()).toHaveLength(1)
      expect(planOptions()[0]!.onlyWeekday).toBe(MONDAY)
      expect(writes().at(-1)!.params.slice(0, 6)).toEqual(movedTo(MOVED))
    })

    it('gives the day the edited row was moved from its session again', async () => {
      const wednesday = '2026-01-14T08:00:00.000Z'
      proxy.respond = storedAs({
        upcoming: [{ id: EVENT, startAt: MONDAY_START, movedFromAt: wednesday }],
      })
      const planned = (at: string) => ({ ...PLANNED_ROWS[0]!, startAt: new Date(at) })
      vi.mocked(planSeriesGeneration)
        .mockResolvedValueOnce({ rows: PLANNED_ROWS, generatedThrough: PLANNED_MARK })
        .mockResolvedValueOnce({
          rows: [planned(wednesday), planned('2026-01-21T08:00:00.000Z')],
          generatedThrough: PLANNED_MARK,
        })

      await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

      const [, former] = planOptions()
      expect(former).toEqual(
        expect.objectContaining({ onlyWeekday: 3, onlySlots: [0], leftOut: new Set([EVENT]) }),
      )
      const inserted = writes().find((call) => call.sql.startsWith('insert'))!
      expect(inserted.params).toContain(wednesday)
      // Of that weekday's days, that one alone.
      expect(inserted.params).not.toContain('2026-01-21T08:00:00.000Z')
      // The new row's day is in no scope: the check reads every row that goes.
      const check = proxy.calls.filter((call) => call.sql.startsWith('select 1 / (count(*)'))[1]!
      expect(shape(check.sql)).not.toContain('extract(dow')
    })

    it.each<[string, Partial<Upcoming>]>([
      ['done', { status: 'completed' }],
      ['checked in', { checkedIn: true }],
      ['over', { startAt: '2026-01-05T08:00:00.000Z' }],
    ])('gives that day none while the edited row is %s: it still stands for it', async (_, row) => {
      proxy.respond = storedAs({
        event: row.startAt ? { startAt: row.startAt, endAt: '2026-01-05T08:30:00.000Z' } : {},
        upcoming: [
          {
            id: EVENT,
            startAt: MONDAY_START,
            movedFromAt: '2026-01-14T08:00:00.000Z',
            ...row,
          },
        ],
      })
      const target = row.startAt
        ? { startAt: '2026-01-05T09:00:00.000Z', endAt: '2026-01-05T09:30:00.000Z' }
        : MOVED

      expect(await updateSeriesDayFor(USER, { eventId: EVENT, ...target })).toHaveProperty('data')

      expect(planOptions()).toHaveLength(1)
    })

    describe('the edited row’s new day, once saved', () => {
      const wednesday = '2026-01-14T08:00:00.000Z'
      const over = { startAt: '2026-01-05T08:00:00.000Z' }

      it.each<[string, boolean, Partial<Upcoming>]>([
        ['moved there and done', true, { movedFromAt: wednesday, status: 'completed' }],
        ['moved there and checked in', true, { movedFromAt: wednesday, checkedIn: true }],
        ['moved there and begun', true, { movedFromAt: '2025-12-31T08:00:00.000Z', ...over }],
        ['moved there and still to come', false, { movedFromAt: wednesday }],
        ['done and never moved', false, { status: 'completed' }],
      ])('beside one %s, has a session of its own: %s', async (_name, own, row) => {
        const target = row.startAt
          ? { startAt: '2026-01-05T10:00:00.000Z', endAt: '2026-01-05T10:30:00.000Z' }
          : MOVED
        const end = '2026-01-05T08:30:00.000Z'
        proxy.respond = storedAs({
          event: row.startAt ? { startAt: row.startAt, endAt: end } : {},
          upcoming: [{ id: EVENT, startAt: MONDAY_START, ...row }],
        })
        vi.mocked(planSeriesGeneration).mockResolvedValueOnce({
          rows: [{ ...PLANNED_ROWS[0]!, startAt: new Date(target.startAt) }],
          generatedThrough: PLANNED_MARK,
        })

        await updateSeriesDayFor(USER, { eventId: EVENT, ...target })

        const inserted = writes().filter((call) => call.sql.startsWith('insert into "events"'))
        expect(inserted.some(({ params }) => params.includes(target.startAt))).toBe(own)
      })

      it('is read for one that has begun as well', async () => {
        await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

        expect(shape(read().sql)).toContain(
          'or ("events"."id" = ? and "events"."moved_from_at" is not null)',
        )
      })
    })

    it('leaves a session moved onto the weekday beside the day’s own', async () => {
      proxy.respond = storedAs({
        upcoming: [
          { id: 'own', startAt: '2026-01-19T08:00:00.000Z' },
          {
            id: 'from-wednesday',
            startAt: '2026-01-19T10:00:00.000Z',
            movedFromAt: '2026-01-21T08:00:00.000Z',
          },
        ],
      })

      await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs', ...MOVED })

      expect(planOptions()[0]).toEqual(
        expect.objectContaining({
          onlyWeekday: MONDAY,
          leftOut: new Set(['from-wednesday']),
          keptSlotStarts: [],
        }),
      )
      // The writes tell it by where it came from: no id is named.
      expect(deleted().params).not.toContain('from-wednesday')
    })

    it.each([
      ['beside the day’s own, is left as it is', ['own', 'stray'], ['stray']],
      ['alone there, is that day’s own', ['stray'], []],
      ['two of them alone there: the first is its own', ['stray', 'later'], ['later']],
    ])('a session off its time with no stored origin, %s', async (_, ids, left) => {
      const starts: Readonly<Record<string, string>> = {
        own: '2026-01-19T08:00:00.000Z',
        stray: '2026-01-19T10:00:00.000Z',
        later: '2026-01-19T12:00:00.000Z',
      }
      proxy.respond = storedAs({ upcoming: ids.map((id) => ({ id, startAt: starts[id]! })) })

      await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs', ...MOVED })

      expect(planOptions()[0]!.leftOut).toEqual(new Set(left))
      const fill = writes().at(-2)!
      for (const id of ids) {
        expect(deleted().params.includes(id)).toBe(left.includes(id))
        expect(fill.params.includes(id)).toBe(left.includes(id))
      }
    })

    it('makes no second session for the day one was moved from, off the weekday', async () => {
      const moved = { id: 'moved', startAt: '2026-01-20T08:00:00.000Z' }
      const twin = { id: 'twin', startAt: '2026-01-28T08:00:00.000Z' }
      proxy.respond = storedAs({
        upcoming: [
          { ...moved, movedFromAt: '2026-01-19T08:00:00.000Z' },
          // That Monday has its own again: it is rebuilt like any.
          { id: 'own', startAt: '2026-01-26T08:00:00.000Z' },
          { ...twin, movedFromAt: '2026-01-26T08:00:00.000Z' },
          { id: 'dateless', startAt: null },
        ],
      })

      await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

      expect(planOptions()[0]).toEqual(
        expect.objectContaining({
          leftOut: new Set(),
          keptSlotStarts: [{ startAt: new Date('2026-01-19T08:00:00.000Z'), slot: 0 }],
        }),
      )
      // The batch fails when another one left the weekday, or came back, since.
      const check = proxy.calls.find((call) => call.sql.startsWith('select 1 / (count(*)'))!
      expect(check.params).toContain(JSON.stringify(['moved', 'twin']))
      expect(shape(check.sql)).toContain(`(${CAME_FROM} and not ${ON_WEEKDAY})`)
    })

    it('a series never generated has no mark to stop at: the whole rule is rebuilt', async () => {
      proxy.respond = storedAs({ series: { generatedThrough: null } })

      await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

      const deleted = writes().find((call) => call.sql.startsWith('delete'))!
      expect(shape(deleted.sql)).not.toContain(ON_WEEKDAY)
      const [, , window, options] = vi.mocked(planSeriesGeneration).mock.calls[0]!
      expect(options?.onlyWeekday).toBeUndefined()
      expect(window).toEqual(resolveGenerationWindow(NOW))
    })

    it('inserts no planned row on the edited row’s day, then moves it, then fills the weekday', async () => {
      await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Legs', ...MOVED })

      const statements = writes()
      const inserted = statements.findIndex((call) => call.sql.startsWith('insert'))
      expect(statements[inserted]!.params).toContain('2026-01-19T09:00:00.000Z')
      expect(statements[inserted]!.params).not.toContain(MOVED.startAt)
      const moved = statements[inserted + 1]!
      expect(shape(moved.sql)).toBe(EDITED_UPDATE)
      expect(moved.params).toEqual([
        'Legs',
        MOVED.startAt,
        MOVED.endAt,
        new Date(MOVED.startAt),
        NOW.toISOString(),
        'pending',
        NOW.toISOString(),
        EVENT,
        USER,
        SERIES,
      ])
      expect(statements[inserted + 2]!.sql).toContain(' set "title" = $1, "updated_at" = $2 where')
      // Its start goes in plain there: this holds a row moved since to the day it is on.
      expect(shape(statements[inserted + 3]!.sql)).toMatch(TITLES_TIGHTENED)
      expect(statements).toHaveLength(inserted + 4)
    })

    it('with no planned row on its day, nothing is dropped and it still moves', async () => {
      vi.mocked(planSeriesGeneration).mockResolvedValue({
        rows: PLANNED_ROWS.slice(1),
        generatedThrough: PLANNED_MARK,
      })

      await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

      const statements = writes()
      expect(statements.at(-2)!.sql.startsWith('insert')).toBe(true)
      expect(statements.at(-2)!.params).toContain('2026-01-19T09:00:00.000Z')
      expect(statements.at(-1)!.params.slice(0, 6)).toEqual(movedTo(MOVED))
    })

    it('a fixed edited row moves with allowFixed', async () => {
      proxy.respond = storedAs({ event: { fixed: true } })

      expect(
        await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED, allowFixed: true }),
      ).toEqual({ data: { weekday: MONDAY } })
      expect(writes().at(-1)!.params.slice(0, 6)).toEqual(movedTo(MOVED))
    })

    describe('an end before the edited row (#873)', () => {
      /** Monday 12 January, 08:30 Berlin: before the edited row's 09:00. */
      const UNTIL = '2026-01-12 07:30:00+00'
      /** Monday 08:00 to 08:30 Berlin: on or before the end. */
      const EARLIER = { startAt: '2026-01-12T07:00:00.000Z', endAt: '2026-01-12T07:30:00.000Z' }
      const DETACH = 'set "series_id" = ?'

      function detaches(): Call[] {
        return writes().filter((call) => shape(call.sql).includes(DETACH))
      }

      function moveIndex(): number {
        return writes().findIndex((call) =>
          shape(call.sql).startsWith(
            `update "events" set "start_at" = ${START_ON_ITS_DAY}, "end_at" = ?`,
          ),
        )
      }

      beforeEach(() => {
        proxy.respond = storedAs({ series: { until: UNTIL } })
      })

      it('never detaches the edited row before its own move, so the move lands', async () => {
        await updateSeriesDayFor(USER, { eventId: EVENT, ...EARLIER })

        const [before, ...after] = detaches()
        // The rows past the end that only a check-in keeps, less the edited one.
        expect(shape(before!.sql)).toContain('"events"."id" <> ?')
        expect(before!.params).toContain(EVENT)
        expect(writes().indexOf(before!)).toBeLessThan(moveIndex())
        expect(writes()[moveIndex()]!.params.slice(0, 6)).toEqual(movedTo(EARLIER))
        // Moved onto or before the end: it stays in the series.
        expect(after).toEqual([])
      })

      it('moved and still past the end, the edited row is detached after its move', async () => {
        await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

        const edited = detaches().at(-1)!
        expect(writes().indexOf(edited)).toBeGreaterThan(moveIndex())
        const where = shape(edited.sql).slice(shape(edited.sql).indexOf(' where '))
        expect(where).toContain('"events"."id" = ?')
        expect(where).toContain('"events"."fixed" = ?')
        expect(where).toContain('not linked')
        expect(where).toContain('exists (select')
        expect(where).not.toContain('not exists (select')
        expect(edited.params).toContain(EVENT)
        expect(edited.params[0]).toBeNull()
      })

      // An end is inclusive (`start_at > until` is past it): a row moved to
      // start right on the end stays in the series, as one moved before it.
      it('moved to start right on the end, the edited row stays in the series', async () => {
        const AT_END = { startAt: '2026-01-12T07:30:00.000Z', endAt: '2026-01-12T08:00:00.000Z' }

        await updateSeriesDayFor(USER, { eventId: EVENT, ...AT_END })

        expect(writes()[moveIndex()]!.params.slice(0, 6)).toEqual(movedTo(AT_END))
        const afterMove = writes().slice(moveIndex() + 1)
        expect(afterMove.filter((call) => shape(call.sql).includes(DETACH))).toEqual([])
        expect(afterMove.filter((call) => call.sql.startsWith('delete'))).toEqual([])
      })

      it('detaches rows past the end on the weekday alone, as its DELETE removes them', async () => {
        await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

        expect(shape(deleted().sql)).toContain(OF_WEEKDAY_SLOTS)
        expect(shape(detaches()[0]!.sql)).toContain(OF_WEEKDAY)
      })

      // Nothing of the series stands past its end: moved past it with no
      // check-in, the edited row is deleted, as a rule edit deletes any such row.
      it('moved past the end with no check-in, the edited row is deleted after its move', async () => {
        await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

        const removed = writes()
          .slice(moveIndex() + 1)
          .filter((call) => call.sql.startsWith('delete'))
        expect(removed).toHaveLength(1)
        const where = shape(removed[0]!.sql)
        expect(where).toContain('"events"."id" = ?')
        expect(where).toContain('"events"."series_id" = ?')
        expect(where).toContain('"events"."fixed" = ?')
        expect(where).toContain('not linked')
        expect(where).toContain('not exists (select')
        expect(removed[0]!.params).toContain(EVENT)
        // After the edited row's detach: a checked-in row has left the series by then.
        expect(writes().indexOf(removed[0]!)).toBeGreaterThan(writes().indexOf(detaches().at(-1)!))
      })

      it('a fixed series moved with allowFixed: past the end, the edited row is detached still fixed', async () => {
        proxy.respond = storedAs({ series: { until: UNTIL, fixed: true } })

        await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED, allowFixed: true })

        const edited = detaches().at(-1)!
        expect(shape(edited.sql)).not.toContain('"fixed" = ?,')
        expect(shape(edited.sql)).not.toContain('"events"."fixed" = ?')
        expect(edited.params[0]).toBeNull()
      })
    })

    it('every other row on its slot: the plan stops at the stored mark', async () => {
      proxy.respond = storedAs({
        upcoming: [{ id: 'wednesday', startAt: '2026-01-14T08:00:00.000Z' }],
      })

      await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

      const [, , window, options] = vi.mocked(planSeriesGeneration).mock.calls[0]!
      expect(options?.onlyWeekday).toBe(MONDAY)
      expect(window).toEqual({ from: NOW, to: new Date('2026-02-28T00:00:00.001Z') })
    })
  })

  it('a rebuild that fails answers the rule edit’s own error', async () => {
    proxy.failBatch = true

    const result = await updateSeriesDayFor(USER, { eventId: EVENT, ...MOVED })

    expect(result).toEqual({
      error: "Couldn't update this series' upcoming events. Save again to retry.",
    })
    expect(revalidatePath).not.toHaveBeenCalled()
  })
})
