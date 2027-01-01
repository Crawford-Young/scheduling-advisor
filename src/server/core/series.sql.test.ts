// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type * as SeriesKeep from '@/server/core/series-keep'

// The series deletes, as the SQL that would reach Postgres (#291). A rule
// change and a "delete future" each remove many rows in one statement, so each
// DELETE must name the user, the series, the row's own `fixed = false` and the
// time bound in its own WHERE. The core runs here over a real drizzle query
// builder on the pg-proxy driver, in the style of
// src/server/mcp/fixed-attack.test.ts; `respond` plays the database.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

/** Where a batch begins in the recorded calls. */
const BATCH = vi.hoisted(() => '-- batch')

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
}))

// Edited plans are read and carried in real Postgres
// (tests/integration/series-replaced.pg.test.ts): no queued read is spent here.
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
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/generation', () => ({ planSeriesGeneration: vi.fn() }))
vi.mock('@/server/sharing-defaults', () => ({ resolveSharingFor: vi.fn() }))
// The import's condition is pinned as text in its own test
// (src/server/google-import/skip-slots.test.ts); here a stand-in shows where it sits.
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
  // pg-proxy has no batch: this one marks where it begins, then sends its
  // statements in order, as neon-http's one transaction request does.
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    proxy.calls.push({ sql: BATCH, params: [] })
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

import { getTableColumns, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { eventSeries } from '@/db/schema'
import type { DayVariant } from '@/lib/schemas/series-variants'
import {
  createDaySeriesFor,
  createSeriesFor,
  deleteSeriesFor,
  updateSeriesFor,
} from '@/server/core/series'
import { planSeriesGeneration } from '@/server/generation'
import { resolveSharingFor } from '@/server/sharing-defaults'
import { zoneClock } from '@/server/zone-clock'

const USER = 'user-a'
const SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const NOW = new Date('2026-01-05T09:30:00.000Z')
/** A start on a zone's clock, as sent, and the offsets and instants bound for it. */
const ON_CLOCK =
  '(("events"."start_at" at time zone \'UTC\') + (?::int[])[width_bucket("events"."start_at", ?::timestamptz[])] * interval \'1 second\')'
const MOVED_FROM_ON_CLOCK = ON_CLOCK.replaceAll('"start_at"', '"moved_from_at"')
const clockParams = (zone: string): unknown[] =>
  new PgDialect().sqlToQuery(zoneClock(zone)(sql``)).params
const STAMP = '2026-01-01 00:00:00+00'

const UPCOMING_PENDING = [
  '("events"."series_id" = ? and "events"."user_id" = ?',
  ' and "events"."status" = ? and "events"."start_at" > ?)',
].join('')
/** What `UPCOMING_PENDING` binds, in order: series, user, status, the time bound. */
const UPCOMING_PENDING_PARAMS = [SERIES, USER, 'pending', NOW.toISOString()]
/** The stand-in for the import's "no link points at this event" condition (mocked above). */
const NOT_LINKED = 'not linked'
/** Nobody set the row's own sharing. */
const NOT_BY_HAND =
  'not coalesce("events"."sharing_by_hand", "events"."updated_at" is distinct from "events"."created_at")'
/** No check-in names the row (#771): the real condition, as src/server/check-in-kept.ts builds it. */
const NO_CHECK_IN =
  'not exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")'
/** What a series delete's batch begins with (src/server/person-lock.ts). */
const PERSON_LOCK = 'select "id" from "users" where "users"."id" = ? for no key update'
const OWN_SERIES_ROW = '("event_series"."id" = ? and "event_series"."user_id" = ?)'
/** The caller's series row while it stands on its own, never merged into another (cybond-specs#57). */
const STANDING_SERIES_ROW = `(${OWN_SERIES_ROW} and "event_series"."merged_into_id" is null)`
const FIXED_SERIES_ROW = `select "id" from "event_series" where (${OWN_SERIES_ROW} and "event_series"."fixed" = ?)`
const NO_FIXED_OCCURRENCE = [
  'not exists (select "id" from "events" where (',
  '"events"."series_id" = ? and "events"."user_id" = ? and "events"."fixed" = ?))',
].join('')

/** A statement with its numbered placeholders made one mark, so a case can read its shape. */
function shape(sql: string): string {
  return sql.replaceAll(/\$\d+/g, '?')
}

function deletes(): Call[] {
  return proxy.calls
    .filter((call) => call.sql.startsWith('delete from'))
    .map((call) => ({ sql: shape(call.sql), params: call.params }))
}

/** One `event_series` row as the driver answers it: a value per column, in column order. */
function seriesAnswer(overrides: Record<string, unknown> = {}): unknown[][] {
  const row: Record<string, unknown> = {
    id: SERIES,
    userId: USER,
    title: 'Gym',
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    fixed: false,
    details: [],
    freq: 'daily',
    startMinutes: 540,
    durationMin: 30,
    dayVariants: [],
    slots: [],
    createdAt: STAMP,
    updatedAt: STAMP,
    ...overrides,
  }
  return [Object.keys(getTableColumns(eventSeries)).map((column) => row[column] ?? null)]
}

/** Plays a stored series through a rule change: the read, then the row's own UPDATE. */
function ruleChangeOf(stored: Record<string, unknown>) {
  return ({ sql }: Call): unknown[][] => {
    // The days a save that keeps the upcoming sessions' sharing plans through.
    if (sql.startsWith('select coalesce(')) return []
    if (sql.startsWith('select') && sql.includes('from "event_series"')) return seriesAnswer(stored)
    if (sql.startsWith('update "event_series"')) {
      return seriesAnswer({ ...stored, fixed: false, startMinutes: 600 })
    }
    return []
  }
}

/** The mark the plan answers: where the rebuilt rows end. */
const PLANNED_MARK = new Date('2026-03-02T00:00:00.000Z')

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers({ now: NOW })
  proxy.calls.length = 0
  proxy.respond = () => []
  vi.mocked(planSeriesGeneration).mockResolvedValue({ rows: [], generatedThrough: PLANNED_MARK })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('the rule change’s DELETE (#291)', () => {
  it('names the user, the series, pending, the time bound and the row’s own fixed = false', async () => {
    proxy.respond = ruleChangeOf({})

    const result = await updateSeriesFor(USER, { id: SERIES, startMinutes: 600 })

    expect(result).toHaveProperty('data')
    expect(deletes()).toEqual([
      {
        sql: `delete from "events" where (${UPCOMING_PENDING} and "events"."fixed" = ? and ${NOT_LINKED} and ${NO_CHECK_IN})`,
        params: [...UPCOMING_PENDING_PARAMS, false],
      },
    ])
  })

  it('un-fixing a fixed series drops only the fixed condition, never a binding', async () => {
    proxy.respond = ruleChangeOf({ fixed: true })

    await updateSeriesFor(USER, { id: SERIES, startMinutes: 600, fixed: false })

    expect(deletes()).toEqual([
      {
        sql: `delete from "events" where (${UPCOMING_PENDING} and ${NOT_LINKED} and ${NO_CHECK_IN})`,
        params: UPCOMING_PENDING_PARAMS,
      },
    ])
  })
})

describe('the weekday-scoped rule change’s DELETE (cybond-specs#46)', () => {
  it('adds the weekday on the series’ own wall clock to the whole DELETE, binding zone and day', async () => {
    // A stored mark to stop at: a series never generated rebuilds the whole rule.
    proxy.respond = ruleChangeOf({
      timeZone: 'Europe/Berlin',
      generatedThrough: '2026-02-28 00:00:00+00',
    })

    const result = await updateSeriesFor(USER, {
      id: SERIES,
      dayVariants: [{ weekday: 1, startMinutes: 420 }],
    })

    expect(result).toHaveProperty('data')
    expect(deletes()).toEqual([
      {
        sql: `delete from "events" where (${UPCOMING_PENDING} and "events"."fixed" = ? and ${NOT_LINKED} and ${NO_CHECK_IN} and ((extract(dow from ${ON_CLOCK}) = ? and ("events"."moved_from_at" is null or coalesce(extract(dow from ${MOVED_FROM_ON_CLOCK}) = ?, false))) and "events"."series_slot" in (?)))`,
        params: [
          ...UPCOMING_PENDING_PARAMS,
          false,
          ...clockParams('Europe/Berlin'),
          1,
          ...clockParams('Europe/Berlin'),
          1,
          0,
        ],
      },
    ])
  })
})

// A fixed series' un-fixing edit keeps its linked occurrences, stored fixed
// because the series was: the batch frees them, in a statement of its own (#416).
describe('the un-fixing rule change’s occurrence UPDATE (#416)', () => {
  function occurrenceUpdates(): Call[] {
    return proxy.calls
      .filter((call) => call.sql.startsWith('update "events"'))
      .map((call) => ({ sql: shape(call.sql), params: call.params }))
  }

  it('names the user, the series, pending, the time bound and fixed = true, and sets only the flag', async () => {
    proxy.respond = ruleChangeOf({ fixed: true })

    const result = await updateSeriesFor(USER, { id: SERIES, startMinutes: 600, fixed: false })

    expect(result).toHaveProperty('data')
    expect(occurrenceUpdates()).toEqual([
      {
        sql: `update "events" set "fixed" = ?, "updated_at" = ? where (${UPCOMING_PENDING} and "events"."fixed" = ?)`,
        params: [false, NOW.toISOString(), ...UPCOMING_PENDING_PARAMS, true],
      },
    ])
  })

  it('goes in the batch after the DELETE, so only the rows that DELETE kept are left to match', async () => {
    proxy.respond = ruleChangeOf({ fixed: true })

    await updateSeriesFor(USER, { id: SERIES, startMinutes: 600, fixed: false })

    expect(proxy.calls.map((call) => shape(call.sql).split(' ').slice(0, 2).join(' '))).toEqual([
      'select "id",',
      'select "id",',
      BATCH,
      'update "event_series"',
      'select 1',
      'delete from',
      'update "events"',
    ])
  })

  it('the other way, for an edit that fixes the series: fixed = true where it is still false', async () => {
    proxy.respond = ruleChangeOf({})

    const result = await updateSeriesFor(USER, { id: SERIES, startMinutes: 600, fixed: true })

    expect(result).toHaveProperty('data')
    expect(occurrenceUpdates()).toEqual([
      {
        sql: `update "events" set "fixed" = ?, "updated_at" = ? where (${UPCOMING_PENDING} and "events"."fixed" = ?)`,
        params: [true, NOW.toISOString(), ...UPCOMING_PENDING_PARAMS, false],
      },
    ])
    expect(proxy.calls.map((call) => shape(call.sql).split(' ')[0])).toEqual([
      'select',
      'select',
      BATCH.split(' ')[0],
      'update',
      'select',
      'delete',
      'update',
    ])
  })

  it('is not sent for a series that was not fixed', async () => {
    proxy.respond = ruleChangeOf({})

    await updateSeriesFor(USER, { id: SERIES, startMinutes: 600 })

    expect(occurrenceUpdates()).toEqual([])
  })
})

// A rule change's DELETE keeps linked events (#416) and occurrences fixed on
// their own (#285): when the same save changes the reminder, the batch gives
// them the new lead time, in a statement of its own (#480).
describe('the reminder-changing rule change’s occurrence UPDATE (#480)', () => {
  function occurrenceUpdates(): Call[] {
    return proxy.calls
      .filter((call) => call.sql.startsWith('update "events"'))
      .map((call) => ({ sql: shape(call.sql), params: call.params }))
  }

  const REMINDER_SET =
    'update "events" set "remind_minutes_before" = ?, "reminder_sent_at" = ?, "updated_at" = ?'
  const OTHER_LEAD_TIME = '"events"."remind_minutes_before" is distinct from ?'

  it('names the user, the series, pending, the time bound and another lead time, and re-arms', async () => {
    proxy.respond = ruleChangeOf({})

    const result = await updateSeriesFor(USER, {
      id: SERIES,
      startMinutes: 600,
      remindMinutesBefore: 10,
    })

    expect(result).toHaveProperty('data')
    expect(occurrenceUpdates()).toEqual([
      {
        sql: `${REMINDER_SET} where (${UPCOMING_PENDING} and ${OTHER_LEAD_TIME})`,
        params: [10, null, NOW.toISOString(), ...UPCOMING_PENDING_PARAMS, 10],
      },
    ])
  })

  it('binds null when the save turns the reminder off', async () => {
    proxy.respond = ruleChangeOf({ remindMinutesBefore: 30 })

    await updateSeriesFor(USER, { id: SERIES, startMinutes: 600, remindMinutesBefore: null })

    expect(occurrenceUpdates()).toEqual([
      {
        sql: `${REMINDER_SET} where (${UPCOMING_PENDING} and ${OTHER_LEAD_TIME})`,
        params: [null, null, NOW.toISOString(), ...UPCOMING_PENDING_PARAMS, null],
      },
    ])
  })

  it('goes in the batch after the DELETE, so only the rows that DELETE kept are left to match', async () => {
    proxy.respond = ruleChangeOf({})

    await updateSeriesFor(USER, { id: SERIES, startMinutes: 600, remindMinutesBefore: 10 })

    expect(proxy.calls.map((call) => shape(call.sql).split(' ').slice(0, 2).join(' '))).toEqual([
      'select "id",',
      'select "id",',
      BATCH,
      'update "event_series"',
      'select 1',
      'delete from',
      'update "events"',
    ])
  })

  it('is not sent when the reminder stays as stored', async () => {
    proxy.respond = ruleChangeOf({ remindMinutesBefore: 30 })

    await updateSeriesFor(USER, { id: SERIES, startMinutes: 600, remindMinutesBefore: 30 })

    expect(occurrenceUpdates()).toEqual([])
  })
})

describe('the rule change is one batch (#295)', () => {
  it('sends the series row, the DELETE and the rebuilt rows together, after the two reads', async () => {
    proxy.respond = ruleChangeOf({})
    vi.mocked(planSeriesGeneration).mockResolvedValueOnce({
      rows: [
        {
          userId: USER,
          seriesId: SERIES,
          title: 'Gym',
          startAt: new Date('2026-01-06T10:00:00.000Z'),
          endAt: new Date('2026-01-06T10:30:00.000Z'),
          status: 'pending',
        },
      ],
      generatedThrough: PLANNED_MARK,
    })

    const result = await updateSeriesFor(USER, { id: SERIES, startMinutes: 600 })

    expect(result).toHaveProperty('data')
    const sent = proxy.calls.map((call) => shape(call.sql))
    expect(sent).toHaveLength(10)
    expect(sent[0]).toMatch(/^select .* from "event_series" where /)
    // The sharing chosen for its single sessions: none, so nothing else is read or written for them.
    expect(sent[1]).toMatch(/^select .* "held_dates", .* where /)
    // The series merged into it: none.
    expect(sent[2]).toMatch(/^select .* from "event_series" where .*"merged_into_id" in \(/)
    // The rows the DELETE is about to remove, for the sharing set on them by hand.
    expect(sent[3]).toMatch(/^select .* from "events" where /)
    // The series row is written only while it holds the rule, the stamped fields and the sharing
    // it was read with (#851, #898), and the batch's next statement, before any occurrence
    // write, fails it when another transaction wrote the row instead.
    expect(sent.slice(4, 7)).toEqual([
      BATCH,
      expect.stringMatching(
        /^update "event_series" set .* where \(\("event_series"\."id" = \? and "event_series"\."user_id" = \?\) and \("event_series"\."freq" = \? and .* and "event_series"\."day_variants" = \? and "event_series"\."slots" = \?\) and \(\("event_series"\."title" = \? and .* and "event_series"\."remind_minutes_before" is null\) and \("event_series"\."visibility" = \? and "event_series"\."location_visible" = \? and "event_series"\."description_visible" = \? and "event_series"\."details" = \?\)\) returning /,
      ),
      'select 1 / ("event_series".xmin = pg_current_xact_id()::xid)::int from "event_series" where ("event_series"."id" = ? and "event_series"."user_id" = ?)',
    ])
    expect(proxy.calls[6]!.params).toEqual([SERIES, USER])
    // The sharing the rebuilt rows were given, checked on the rows the DELETE takes.
    expect(sent[7]).toMatch(/^select 1 \/ \(count\(\*\) .* from "events" where .* for update\) /)
    expect(sent[8]).toMatch(/^delete from "events" where /)
    expect(sent[9]).toMatch(/^insert into "events" /)
    // The stored mark is the plan's: where the rows inserted in the same batch end.
    expect(proxy.calls[5]!.params).toContain(PLANNED_MARK.toISOString())
    expect(proxy.calls[9]!.params).toEqual(expect.arrayContaining([SERIES, USER, 'Gym']))
  })

  // What the steps are and what still refuses the save is held on Postgres:
  // tests/integration/series-sharing-race.pg.test.ts.
  describe('beside an exercise plan', () => {
    const PLAN = {
      id: 'ex',
      kind: 'exercise',
      shared: false,
      plan: {
        routes: [
          {
            id: 'main',
            name: 'Main',
            items: [
              {
                id: 'plank',
                name: 'Plank',
                dose: { kind: 'hold', holds: 3, holdSec: 30 },
                cues: [],
              },
            ],
          },
        ],
      },
    }
    const WHOLE = '"event_series"."details" = ?))'

    /** How the series row's UPDATE takes the seconds of a hold out, once per side it does so on. */
    async function heldSecondsLeftOut(
      details: readonly unknown[],
      save: Partial<Parameters<typeof updateSeriesFor>[1]> = {},
    ): Promise<{ readonly times: number; readonly whole: boolean }> {
      proxy.respond = ruleChangeOf({ details })
      expect(
        await updateSeriesFor(USER, { id: SERIES, startMinutes: 600, ...save }),
      ).toHaveProperty('data')
      const { sql } = proxy.calls.find((call) => call.sql.startsWith('update "event_series"'))!
      const condition = shape(sql).split(' where ')[1]!
      return {
        times: condition.split("when 'hold' then part.value - 'holdSec'").length - 1,
        whole: condition.includes(WHOLE),
      }
    }

    it('a save that sends no blocks leaves the steps of a check-in out of both lists', async () => {
      expect(await heldSecondsLeftOut([PLAN])).toEqual({ times: 2, whole: false })
    })

    it.each([
      ['a stored list without a plan', [], {}],
      ['a stored list that does not parse', [PLAN, 1], {}],
      ['a save that sends its blocks', [PLAN], { details: [] }],
    ])('%s: the lists are compared whole', async (_, details, save) => {
      expect(await heldSecondsLeftOut(details, save)).toEqual({ times: 0, whole: true })
    })
  })

  // A reminder already pushed for a start that stands must not go out again.
  it('rewrites the row whose reminder may have gone out, and neither deletes nor inserts it', async () => {
    const ROW = '22222222-2222-4222-8222-222222222222'
    const START = '2026-01-05T09:35:00.000Z'
    const change = ruleChangeOf({ remindMinutesBefore: 10 })
    proxy.respond = (call) =>
      call.sql.includes('order by "events"."reminder_sent_at"')
        ? [[ROW, SERIES, START, 10, 0, 'Gym']]
        : change(call)
    vi.mocked(planSeriesGeneration).mockResolvedValueOnce({
      rows: [
        {
          userId: USER,
          seriesId: SERIES,
          title: 'Gym',
          startAt: new Date(START),
          endAt: new Date('2026-01-05T10:35:00.000Z'),
          status: 'pending',
          remindMinutesBefore: 10,
        },
      ],
      generatedThrough: PLANNED_MARK,
    })

    await updateSeriesFor(USER, { id: SERIES, durationMin: 60 })

    const batch = proxy.calls.slice(proxy.calls.findIndex((call) => call.sql === BATCH) + 1)
    const sent = batch.map((call) => shape(call.sql))
    expect(sent.map((sql) => sql.split(' ')[0])).toEqual([
      'update',
      'select',
      'select',
      'delete',
      'update',
    ])
    expect(sent[3]).toContain('"events"."id" not in (?)')
    expect(batch[3]!.params).toContain(ROW)
    expect(sent[4]).toMatch(/^update "events" set .* where \("events"\."id" = \? and /)
    expect(sent[4]).toContain(
      '"reminder_sent_at" = case when "events"."start_at" is distinct from ? then null else "events"."reminder_sent_at" end',
    )
    // Written while it is on the day and under the title it was looked up with.
    expect(sent[4]).toMatch(
      /"start_at" = \?::timestamptz \+ interval '0' \* \(1 \/ \(.* is not distinct from \?::int and "events"\."title" = \?\)::int\)/,
    )
    // Only a row the DELETE would have taken: one fixed or checked in since stays as it is.
    expect(sent[4]).toContain(NO_CHECK_IN)
    expect(batch[4]!.params).toEqual(expect.arrayContaining([ROW, '2026-01-05T10:35:00.000Z']))
  })

  it('with nothing to rebuild, the batch is the series row, its commit point and the DELETE', async () => {
    proxy.respond = ruleChangeOf({})

    await updateSeriesFor(USER, { id: SERIES, startMinutes: 600 })

    expect(proxy.calls.map((call) => shape(call.sql).split(' ')[0])).toEqual([
      'select',
      'select',
      BATCH.split(' ')[0],
      'update',
      'select',
      'delete',
    ])
  })
})

/**
 * The stamp every series row write stores (#473): the database's clock, and a
 * step past the stamp the row holds, so the sweep's millisecond guard (#386)
 * sees every write, two in one millisecond and a revert included (#456).
 */
const MONOTONIC_STAMP =
  '"updated_at" = greatest(now() at time zone \'utc\', "event_series"."updated_at" + interval \'1 millisecond\')'

describe('every series row write stamps `updated_at` monotonically (#473)', () => {
  function seriesWrites(): Call[] {
    return proxy.calls.filter((call) => call.sql.startsWith('update "event_series"'))
  }

  it('the rule change’s series UPDATE, in its batch', async () => {
    proxy.respond = ruleChangeOf({})

    await updateSeriesFor(USER, { id: SERIES, startMinutes: 600 })

    const [write] = seriesWrites()
    expect(write!.sql).toContain(MONOTONIC_STAMP)
    expect(write!.params).not.toContain(NOW.toISOString())
  })

  it('a fill-field edit', async () => {
    proxy.respond = ({ sql }) =>
      sql.startsWith('select') || sql.startsWith('update "event_series"')
        ? seriesAnswer({ title: sql.startsWith('update') ? 'Run' : 'Gym' })
        : []

    await updateSeriesFor(USER, { id: SERIES, title: 'Run' })

    expect(seriesWrites()).toHaveLength(1)
    expect(seriesWrites()[0]!.sql).toContain(MONOTONIC_STAMP)
    expect(seriesWrites()[0]!.params).not.toContain(NOW.toISOString())
  })

  it('a reminder save’s series UPDATE, in its batch (#387)', async () => {
    proxy.respond = carryOf({ remindMinutesBefore: null }, { remindMinutesBefore: 30 })

    await updateSeriesFor(USER, { id: SERIES, remindMinutesBefore: 30 })

    expect(seriesWrites()).toHaveLength(1)
    expect(seriesWrites()[0]!.sql).toContain(MONOTONIC_STAMP)
    expect(seriesWrites()[0]!.params).not.toContain(NOW.toISOString())
  })
})

/** Plays a stored series through a save that changes no rule: the read, then the row's own UPDATE. */
function carryOf(stored: Record<string, unknown>, saved: Record<string, unknown>) {
  return ({ sql }: Call): unknown[][] => {
    if (sql.startsWith('select') && sql.includes('from "event_series"')) return seriesAnswer(stored)
    if (sql.startsWith('update "event_series"')) return seriesAnswer({ ...stored, ...saved })
    return []
  }
}

// A save that changes `fixed` or the reminder and no rule (#387): the series
// row and the carry to its upcoming occurrences go in ONE batch, one
// transaction on neon-http, as the rule change does (#295): the two are never
// out of step, and a failure writes neither, so nothing is put back.
describe('a fixed or reminder save is one batch (#387)', () => {
  const REARM = `case when "events"."remind_minutes_before" is distinct from ? then null else "events"."reminder_sent_at" end`

  function statements(): string[] {
    return proxy.calls.map((call) => shape(call.sql).split(' ').slice(0, 2).join(' '))
  }

  function occurrenceUpdates(): Call[] {
    return proxy.calls
      .filter((call) => call.sql.startsWith('update "events"'))
      .map((call) => ({ sql: shape(call.sql), params: call.params }))
  }

  it('sends the series row, then the reminder carry to its upcoming occurrences, after the one read', async () => {
    proxy.respond = carryOf({ remindMinutesBefore: null }, { remindMinutesBefore: 10 })

    const result = await updateSeriesFor(USER, { id: SERIES, remindMinutesBefore: 10 })

    expect(result).toEqual({ data: expect.objectContaining({ remindMinutesBefore: 10 }) })
    expect(statements()).toEqual([
      'select "id",',
      BATCH,
      'update "event_series"',
      'select 1',
      'update "events"',
    ])
    expect(shape(proxy.calls[2]!.sql)).toMatch(
      /^update "event_series" set .* where \(\("event_series"\."id" = \? and "event_series"\."user_id" = \?\) and "event_series"\."merged_into_id" is null\) returning /,
    )
    expect(occurrenceUpdates()).toEqual([
      {
        sql: `update "events" set "remind_minutes_before" = ?, "reminder_sent_at" = ${REARM}, "updated_at" = ? where ${UPCOMING_PENDING}`,
        params: [10, 10, NOW.toISOString(), ...UPCOMING_PENDING_PARAMS],
      },
    ])
  })

  it('a fixed save: the same batch, the carry setting only the flag', async () => {
    proxy.respond = carryOf({ fixed: false }, { fixed: true })

    await updateSeriesFor(USER, { id: SERIES, fixed: true })

    expect(statements()).toEqual([
      'select "id",',
      BATCH,
      'update "event_series"',
      'select 1',
      'update "events"',
    ])
    expect(occurrenceUpdates()).toEqual([
      {
        sql: `update "events" set "fixed" = ?, "updated_at" = ? where ${UPCOMING_PENDING}`,
        params: [true, NOW.toISOString(), ...UPCOMING_PENDING_PARAMS],
      },
    ])
  })

  it('fixed and the reminder together: one carry in the batch', async () => {
    proxy.respond = carryOf(
      { fixed: true, remindMinutesBefore: 30 },
      { fixed: false, remindMinutesBefore: null },
    )

    await updateSeriesFor(USER, { id: SERIES, fixed: false, remindMinutesBefore: null })

    expect(statements()).toEqual([
      'select "id",',
      BATCH,
      'update "event_series"',
      'select 1',
      'update "events"',
    ])
    expect(occurrenceUpdates()).toEqual([
      {
        sql: `update "events" set "fixed" = ?, "remind_minutes_before" = ?, "reminder_sent_at" = ${REARM}, "updated_at" = ? where ${UPCOMING_PENDING}`,
        params: [false, null, null, NOW.toISOString(), ...UPCOMING_PENDING_PARAMS],
      },
    ])
  })

  it('a failed batch answers the retry error and sends nothing after it: no revert', async () => {
    proxy.respond = ({ sql }) => {
      if (sql.startsWith('update "events"')) throw new Error('the carry failed')
      return carryOf(
        { remindMinutesBefore: null },
        { remindMinutesBefore: 30 },
      )({ sql, params: [] })
    }

    const result = await updateSeriesFor(USER, { id: SERIES, remindMinutesBefore: 30 })

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    expect(statements()).toEqual([
      'select "id",',
      BATCH,
      'update "event_series"',
      'select 1',
      'update "events"',
    ])
  })

  it('answers Not found when the batch’s series write took no row', async () => {
    proxy.respond = ({ sql }) =>
      sql.startsWith('select') ? seriesAnswer({ remindMinutesBefore: null }) : []

    const result = await updateSeriesFor(USER, { id: SERIES, remindMinutesBefore: 30 })

    expect(result).toEqual({ error: 'Not found' })
  })

  it('a save that changes neither sends the series row alone, with no batch', async () => {
    proxy.respond = carryOf({ fixed: true, remindMinutesBefore: 30 }, { location: 'Gym' })

    await updateSeriesFor(USER, {
      id: SERIES,
      location: 'Gym',
      fixed: true,
      remindMinutesBefore: 30,
    })

    expect(statements()).toEqual(['select "id",', 'update "event_series"'])
  })
})

// A save that makes the sharing stricter carries it to every row of the series,
// in the batch of its own write: one UPDATE that names the user and the series,
// with no time or status bound, and only the rows still looser. A second one,
// right after it, does the same to the rows left on the series merged into it.
describe('the stricter sharing’s occurrence UPDATE', () => {
  const note = (shared: boolean) => ({ id: 'n1', kind: 'note', text: 'Towel', shared })
  const SHARED = {
    visibility: 'public',
    locationVisible: true,
    descriptionVisible: true,
    details: [note(true)],
  }
  const SERIES_ROWS = '"events"."series_id" = ? and "events"."user_id" = ?'
  const MERGED_ROWS =
    '("events"."series_id" in (with recursive "family"("id") as (select "r"."id" from "event_series" as "r" where "r"."user_id" = ? and "r"."id" in (?) union select "m"."id" from "event_series" as "m" join "family" on "m"."merged_into_id" = "family"."id" where "m"."user_id" = ?) select "family"."id" from "family") and "events"."series_id" <> ?) and "events"."user_id" = ?'
  const MERGED_PARAMS = [USER, SERIES, USER, SERIES, USER]
  // The events added to the series or its sources, only when this batch wrote it.
  const ADDED_ROWS =
    '(("events"."series_id" is null and "events"."user_id" = ? and "events"."id" in (select "a"."event_id" from "series_merge_events" as "a" join "series_merges" as "add" on "add"."id" = "a"."merge_id" where "add"."user_id" = ? and not "add"."target_created" and "add"."target_series_id" in (with recursive "family"("id") as (select "r"."id" from "event_series" as "r" where "r"."user_id" = ? and "r"."id" in (?) union select "m"."id" from "event_series" as "m" join "family" on "m"."merged_into_id" = "family"."id" where "m"."user_id" = ?) select "family"."id" from "family"))) and exists (select "id" from "event_series" where ("event_series"."id" = ? and "event_series"."user_id" = ? and "event_series".xmin = pg_current_xact_id()::xid))) and "events"."user_id" = ?'
  const ADDED_PARAMS = [...[USER, USER, USER, SERIES, USER], ...[SERIES, USER, USER]]
  const HAS_SHARED = '"events"."details" @> ?::jsonb'
  const UNSHARED_BLOCKS =
    '(select jsonb_agg(case when ("events"."details" @> ?::jsonb and ?::jsonb @> jsonb_build_array(block -> \'id\')) then block || \'{"shared": false}\'::jsonb else block end order by place) from jsonb_array_elements("events"."details") with ordinality as listed(block, place))'
  const SHARED_N1 = JSON.stringify([{ id: 'n1', shared: true }])
  const N1 = JSON.stringify(['n1'])
  /** The rows standing on a weekday, and those moved from it by hand; and what they bind. */
  const ON_OR_FROM = `(extract(dow from ${ON_CLOCK}) = ? or coalesce(extract(dow from ${MOVED_FROM_ON_CLOCK}) = ?, false))`
  const onOrFrom = (zone: string, weekday: number): unknown[] => [
    ...clockParams(zone),
    weekday,
    ...clockParams(zone),
    weekday,
  ]

  function occurrenceUpdates(): Call[] {
    return proxy.calls
      .filter((call) => call.sql.startsWith('update "events"'))
      .map((call) => ({ sql: shape(call.sql), params: call.params }))
  }

  function statements(): string[] {
    return proxy.calls.map((call) => shape(call.sql).split(' ').slice(0, 2).join(' '))
  }

  it('a stricter level: the looser levels alone are rewritten, beside any rule edit', async () => {
    proxy.respond = ruleChangeOf(SHARED)

    await updateSeriesFor(USER, { id: SERIES, visibility: 'busy' })

    const looser = '("events"."visibility" = ? or "events"."visibility" = ?)'
    const set = `update "events" set "visibility" = case when ${looser} then ? else "events"."visibility" end, "updated_at" = ?`
    const setParams = ['public', 'friends', 'busy', NOW.toISOString()]
    expect(occurrenceUpdates()).toEqual([
      {
        sql: `${set} where (${SERIES_ROWS} and ${looser})`,
        params: [...setParams, SERIES, USER, 'public', 'friends'],
      },
      {
        sql: `${set} where (${MERGED_ROWS} and ${looser})`,
        params: [...setParams, ...MERGED_PARAMS, 'public', 'friends'],
      },
      {
        sql: `${set} where (${ADDED_ROWS} and ${looser})`,
        params: [...setParams, ...ADDED_PARAMS, 'public', 'friends'],
      },
    ])
    expect(statements()).toEqual([
      'select "id",',
      BATCH,
      'update "event_series"',
      'select 1',
      'update "events"',
      'update "events"',
      'update "events"',
      'update "series_merges"',
      'update "series_merges"',
    ])
  })

  it('every share switched off: one UPDATE of the rows that still have one, its blocks bound as values', async () => {
    proxy.respond = ruleChangeOf(SHARED)

    await updateSeriesFor(USER, {
      id: SERIES,
      locationVisible: false,
      descriptionVisible: false,
      details: [note(false)],
    })

    expect(occurrenceUpdates()[0]).toEqual({
      sql: `update "events" set "location_visible" = ?, "description_visible" = ?, "details" = case when ${HAS_SHARED} then ${UNSHARED_BLOCKS} else "events"."details" end, "updated_at" = ? where (${SERIES_ROWS} and ("events"."location_visible" = ? or "events"."description_visible" = ? or ${HAS_SHARED}))`,
      params: [
        ...[false, false, SHARED_N1, SHARED_N1, N1, NOW.toISOString()],
        ...[SERIES, USER, true, true, SHARED_N1],
      ],
    })
  })

  it('a block switched off on one weekday: the rows on it or moved from it, in the series’ zone', async () => {
    proxy.respond = ruleChangeOf({ ...SHARED, timeZone: 'Europe/Berlin' })

    await updateSeriesFor(USER, {
      id: SERIES,
      dayVariants: [{ weekday: 1, details: [note(false)] }],
    })

    const [update, onMerged] = occurrenceUpdates()
    const mondays = `(${HAS_SHARED} and "events"."series_slot" in (?) and ${ON_OR_FROM})`
    expect(update!.sql).toContain(`where (${SERIES_ROWS} and ${mondays})`)
    expect(update!.params.slice(-10)).toEqual([
      SERIES,
      USER,
      SHARED_N1,
      0,
      ...onOrFrom('Europe/Berlin', 1),
    ])
    // The other weekdays still share it, so it goes off on that one there too,
    // at every time: a merged series' rows have its own numbers.
    expect(onMerged!.sql).toContain(`where (${MERGED_ROWS} and (${HAS_SHARED} and ${ON_OR_FROM}))`)
    expect(onMerged!.params.slice(-7)).toEqual([SHARED_N1, ...onOrFrom('Europe/Berlin', 1)])
  })

  it('the series’ own block switched off: every row but those of a weekday whose list still shares it', async () => {
    const lists = [
      { weekday: 1, details: [] },
      { weekday: 2, details: [note(false)] },
      { weekday: 3, details: [note(true)] },
    ]
    proxy.respond = ruleChangeOf({ ...SHARED, timeZone: 'Europe/Berlin', dayVariants: lists })

    await updateSeriesFor(USER, { id: SERIES, details: [note(false)] })

    const [own] = occurrenceUpdates()
    const everyDayBut = [0, 1, 2, 4, 5, 6].flatMap((day) => onOrFrom('Europe/Berlin', day))
    expect(own!.params.join()).toContain([SHARED_N1, 0, ...everyDayBut].join())
  })

  it('the series’ own block switched on: no row of a weekday whose list lacks it', async () => {
    const stored = { ...SHARED, details: [note(false)], timeZone: 'Europe/Berlin' }
    proxy.respond = ruleChangeOf({ ...stored, dayVariants: [{ weekday: 1, details: [] }] })

    await updateSeriesFor(USER, { id: SERIES, details: [note(true)], upcomingSharing: 'share' })

    const [opened] = occurrenceUpdates()
    const everyDayBut = [0, 2, 3, 4, 5, 6].flatMap((day) => [...clockParams('Europe/Berlin'), day])
    expect(opened!.params.join()).toContain([0, ...everyDayBut].join())
  })

  describe('a series several times a day', () => {
    const evening = { slot: 1, startMinutes: 1080, durationMin: 30 }
    const eveningWith = (shared: boolean) => ({ weekday: 1, slot: 1, details: [note(shared)] })
    const stored = { ...SHARED, timeZone: 'Europe/Berlin', slots: [evening] }

    it('a block switched off at one time reaches the rows of that time of that weekday alone', async () => {
      proxy.respond = ruleChangeOf({ ...stored, dayVariants: [eveningWith(true)] })

      await updateSeriesFor(USER, { id: SERIES, dayVariants: [eveningWith(false)] })

      const [own] = occurrenceUpdates()
      expect(own!.sql).toContain(`"events"."series_slot" in (?) and ${ON_OR_FROM}`)
      expect(own!.params.slice(-10)).toEqual([
        SERIES,
        USER,
        SHARED_N1,
        1,
        ...onOrFrom('Europe/Berlin', 1),
      ])
    })

    it('a block switched on at one time does too, and no other row opens', async () => {
      proxy.respond = ruleChangeOf({ ...stored, dayVariants: [eveningWith(false)] })

      const save = { id: SERIES, dayVariants: [eveningWith(true)] }
      await updateSeriesFor(USER, save)
      expect(occurrenceUpdates()).toEqual([])

      await updateSeriesFor(USER, { ...save, upcomingSharing: 'share' })

      const opened = occurrenceUpdates()
      expect(opened).toHaveLength(1)
      expect(opened[0]!.sql).toContain(
        `"events"."series_slot" in (?) and extract(dow from ${ON_CLOCK}) = ?)`,
      )
      expect(opened[0]!.params.join()).toContain([',1', ...clockParams('Europe/Berlin'), 1].join())
    })

    it('the rows of a time the series no longer has follow the series’ own blocks', async () => {
      const everyDay = [0, 1, 2, 3, 4, 5, 6]
      // The morning and the evening have lists of their own on every weekday.
      const dayVariants = everyDay.flatMap((weekday) => [
        { weekday, details: [note(true)] },
        { weekday, slot: 1, details: [note(true)] },
      ])
      proxy.respond = ruleChangeOf({ ...stored, dayVariants })

      await updateSeriesFor(USER, { id: SERIES, details: [note(false)] })

      // Every weekday still shares it, so the sessions of merged series keep it.
      const [own, ...others] = occurrenceUpdates()
      expect(others).toEqual([])
      expect(own!.sql).toContain('"events"."series_slot" not in (?, ?)')
      expect(own!.params.slice(-5)).toEqual([SERIES, USER, SHARED_N1, 0, 1])
    })
  })

  it('a merged series keeps a block on a weekday where another time still shares it', async () => {
    const mondayOff = { weekday: 1, details: [note(false)] }
    proxy.respond = ruleChangeOf({
      ...SHARED,
      timeZone: 'Europe/Berlin',
      dayVariants: [mondayOff],
      // Runs on Mondays alone, with the series' own shared block.
      slots: [{ slot: 1, startMinutes: 1080, durationMin: 30, weekdays: [1] }],
    })

    await updateSeriesFor(USER, {
      id: SERIES,
      dayVariants: [mondayOff, { weekday: 2, details: [note(false)] }],
    })

    // Tuesday alone: Monday's own time shared nothing before, its evening still does.
    const [, onMerged] = occurrenceUpdates()
    expect(onMerged!.sql).toContain(`where (${MERGED_ROWS} and (${HAS_SHARED} and ${ON_OR_FROM}))`)
    expect(onMerged!.params.slice(-7)).toEqual([SHARED_N1, ...onOrFrom('Europe/Berlin', 2)])
  })

  it('blocks switched off on two weekdays: each is asked of a row by itself', async () => {
    const extra = (shared: boolean) => ({ ...note(shared), id: 'n2' })
    proxy.respond = ruleChangeOf({ ...SHARED, details: [note(true), extra(true)] })

    await updateSeriesFor(USER, {
      id: SERIES,
      dayVariants: [
        { weekday: 1, details: [note(false), extra(true)] },
        { weekday: 2, details: [note(true), extra(false)] },
      ],
    })

    const [own] = occurrenceUpdates()
    const rows = `(${HAS_SHARED} and "events"."series_slot" in (?) and ${ON_OR_FROM})`
    const asked = `(${rows} and ?::jsonb @> jsonb_build_array(block -> 'id'))`
    expect(own!.sql).toContain(
      `"details" = case when (${rows} or ${rows}) then (select jsonb_agg(case when (${asked} or ${asked}) then block`,
    )
  })

  describe('a block switched on for one weekday and off for another, with a new time', () => {
    const off = { weekday: 1, details: [note(false)] }
    const on = { weekday: 1, details: [note(true)] }

    it('goes off again after the opening, on the series’ own rows', async () => {
      proxy.respond = ruleChangeOf({ ...SHARED, timeZone: 'Europe/Berlin', dayVariants: [off] })

      await updateSeriesFor(USER, {
        id: SERIES,
        startMinutes: 600,
        dayVariants: [on, { weekday: 2, details: [note(false)] }],
        upcomingSharing: 'share',
      })

      const updates = occurrenceUpdates()
      const opening = updates.findIndex(({ sql }) => sql.includes('and not "events"."details"'))
      expect(opening).toBeGreaterThan(0)
      const [again, ...later] = updates
        .slice(opening + 1)
        .filter(({ sql }) => sql.includes('"details" ='))
      expect(later).toEqual([])
      expect(again!.sql).toBe(updates[0]!.sql)
      expect(again!.params).toEqual(updates[0]!.params)
    })

    it('is sent once when the save opens no block', async () => {
      proxy.respond = ruleChangeOf({ ...SHARED, locationVisible: false })

      await updateSeriesFor(USER, {
        id: SERIES,
        startMinutes: 600,
        locationVisible: true,
        details: [note(false)],
      })

      const ofOwn = occurrenceUpdates().filter(
        ({ sql }) => sql.includes('"details" =') && sql.includes(`where (${SERIES_ROWS} and`),
      )
      expect(ofOwn).toHaveLength(1)
    })
  })

  it('on a rule change it goes after the DELETE and before the detach and the rebuilt rows', async () => {
    proxy.respond = ruleChangeOf(SHARED)
    vi.mocked(planSeriesGeneration).mockResolvedValue({
      rows: [{ userId: USER, title: 'Gym', startAt: NOW, endAt: NOW }],
      generatedThrough: PLANNED_MARK,
    })

    await updateSeriesFor(USER, {
      id: SERIES,
      visibility: 'private',
      startMinutes: 600,
      until: '2026-02-01T00:00:00.000Z',
    })

    expect(statements()).toEqual([
      'select "id",',
      'select "id",',
      'select "id",',
      'select "id",',
      BATCH,
      'update "event_series"',
      'select 1',
      'select 1',
      'delete from',
      'update "events"',
      'update "events"',
      'update "events"',
      'update "series_merges"',
      'update "events"',
      'insert into',
      'update "series_merges"',
    ])
    const [cut, onMerged, onAdded, detach] = occurrenceUpdates()
    expect(cut!.sql).toContain('set "visibility" = ')
    expect(onMerged!.sql).toContain('set "visibility" = ')
    expect(onAdded!.sql).toContain('set "visibility" = ')
    expect(onAdded!.sql).toContain(ADDED_ROWS)
    expect(detach!.sql).toContain('set "series_id" = ')
  })

  it.each([
    ['a block switched off', { details: [note(false)] }, 1],
    ['a stricter level with a new time', { visibility: 'private', startMinutes: 600 }, 2],
    ['a stricter level with a new title', { visibility: 'private', title: 'Swim' }, 1],
  ])('%s writes nothing to events when the series write is refused', async (_, change, reads) => {
    const answer = ruleChangeOf(SHARED)
    proxy.respond = (call) => {
      if (call.sql.startsWith('select 1 /')) throw new Error('division by zero')
      return answer(call)
    }

    const result = await updateSeriesFor(USER, { id: SERIES, ...change })

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    expect(statements()).toEqual([
      ...Array.from({ length: reads }, () => 'select "id",'),
      BATCH,
      'update "event_series"',
      'select 1',
    ])
  })

  it('a save that drops a block writes no session', async () => {
    proxy.respond = ruleChangeOf({ ...SHARED, visibility: 'busy', locationVisible: false })

    await updateSeriesFor(USER, { id: SERIES, details: [] })

    expect(occurrenceUpdates()).toEqual([])
    expect(statements()).toEqual(['select "id",', 'update "event_series"'])
  })

  it('a save that shares more writes the upcoming sessions at the old sharing alone, none fixed', async () => {
    proxy.respond = ruleChangeOf({
      ...SHARED,
      visibility: 'busy',
      locationVisible: false,
      details: [note(false)],
    })
    const save = {
      id: SERIES,
      visibility: 'friends',
      locationVisible: true,
      details: [note(true)],
    }

    // Kept as they are, which is also what a save that says nothing does.
    expect(await updateSeriesFor(USER, save)).toHaveProperty('data')
    expect(await updateSeriesFor(USER, { ...save, upcomingSharing: 'keep' })).toHaveProperty('data')
    expect(occurrenceUpdates()).toEqual([])

    proxy.calls = []
    await updateSeriesFor(USER, { ...save, upcomingSharing: 'share' })

    const stillOff = `("events"."details" @> ?::jsonb and not ${HAS_SHARED})`
    const has = JSON.stringify([{ id: 'n1' }])
    const [opened, ...others] = occurrenceUpdates()
    expect(others).toEqual([])
    expect(opened!.sql).toContain(
      'set "visibility" = case when "events"."visibility" = ? then ? else "events"."visibility" end, "location_visible" = ?, "details" = case when',
    )
    expect(opened!.sql).toContain(
      `where (${UPCOMING_PENDING} and "events"."fixed" = ? and ("events"."visibility" <> 'private' or ${NOT_LINKED}) and ${NOT_BY_HAND} and ("events"."visibility" = ? or "events"."location_visible" = ? or ${stillOff}))`,
    )
    expect(opened!.params.slice(0, 5)).toEqual(['busy', 'friends', true, has, SHARED_N1])
    expect(opened!.params.slice(-5)).toEqual([false, 'busy', false, has, SHARED_N1])
    // The series row holds the sharing the save was worked out from.
    const series = proxy.calls.find((call) => call.sql.startsWith('update "event_series"'))!
    expect(shape(series.sql)).toContain(
      '"event_series"."visibility" = ? and "event_series"."location_visible" = ? and not "event_series"."details" @> ?::jsonb',
    )
    expect(statements()).toEqual([
      'select "id",',
      // The sharing chosen for its sessions: none.
      'select "id",',
      BATCH,
      'update "event_series"',
      'select 1',
      'update "events"',
      'update "series_merges"',
    ])
  })

  // What each does on a database: tests/integration/series-sharing-open-up.pg.test.ts.
  it.each([
    { sent: 'a block sent closed', day: { details: [note(false)] }, held: true },
    {
      sent: 'a block it says it closed',
      day: { details: [note(false)] },
      changed: [{ weekday: 1, ids: ['n1'] }],
      held: true,
    },
    {
      sent: 'a block it names under another weekday alone',
      day: { details: [note(false)] },
      changed: [{ weekday: 2, ids: ['n1'] }],
      held: false,
    },
    {
      sent: 'a block it names under another time of the weekday alone',
      day: { details: [note(false)] },
      changed: [{ weekday: 1, slot: 1, ids: ['n1'] }],
      held: false,
    },
    { sent: 'a block sent open', day: { details: [note(true)] }, held: false },
    { sent: 'no list of its own', day: { title: 'Swim' }, held: true },
    {
      sent: 'its list left as it is',
      day: { title: 'Swim', keepDetails: true },
      read: { title: 'Swim', details: [note(false)] },
      held: false,
    },
  ])(
    'a weekday sent as it was read, with $sent: writes over the lists read alone: $held',
    async ({ day, changed, read = day, held }) => {
      const dayVariants = [{ weekday: 1, ...read }] as DayVariant[]
      proxy.respond = ruleChangeOf({ ...SHARED, details: [], dayVariants })

      await updateSeriesFor(USER, {
        id: SERIES,
        color: 'red',
        dayVariants: [{ weekday: 1, ...day }],
        dayVariantsSharedChanged: changed,
      })

      const series = proxy.calls.find((call) => call.sql.startsWith('update "event_series"'))!
      const [set, where] = shape(series.sql).split(' where ') as [string, string]
      expect(set).toContain('"color" = ?')
      expect(where.includes('"event_series"."day_variants" = ?')).toBe(held)
      expect(series.params.includes(JSON.stringify(dayVariants))).toBe(held)
    },
  )
})

describe('deleteSeriesFor’s DELETEs (#291)', () => {
  /** The read of the events added to the series (cybond-specs#46), before the batch. */
  const ADDED_READ = 'select "title", "start_at", "status", "fixed", exists'
  /** The full list a merged series' calendars are asked for, before its row goes (cybond-specs#90). */
  const LIST_AGAIN = expect.stringContaining('set "sync_token" = ?, "sync_locked_until" = ?')

  it('"delete future": a row goes when it is not fixed itself or the series row is, and no check-in names it', async () => {
    proxy.respond = ({ sql }) => (sql.startsWith('delete from "event_series"') ? [[SERIES]] : [])

    const result = await deleteSeriesFor(USER, { id: SERIES, mode: 'deleteFuture' })

    expect(result).toEqual({ data: { success: true } })
    expect(deletes()).toEqual([
      {
        sql: `delete from "events" where (${UPCOMING_PENDING} and ("events"."fixed" = ? or exists (${FIXED_SERIES_ROW})) and ${NO_CHECK_IN}) returning "id"`,
        params: [...UPCOMING_PENDING_PARAMS, false, SERIES, USER, true],
      },
      {
        sql: `delete from "event_series" where ${STANDING_SERIES_ROW} returning "id"`,
        params: [SERIES, USER],
      },
    ])
  })

  it('with unlessFixed: fixed = false on each row, and nothing when anything is fixed', async () => {
    proxy.respond = ({ sql }) => (sql.startsWith('delete from "event_series"') ? [[SERIES]] : [])

    await deleteSeriesFor(USER, { id: SERIES, mode: 'deleteFuture' }, { unlessFixed: true })

    expect(deletes()).toEqual([
      {
        sql: `delete from "events" where (${UPCOMING_PENDING} and "events"."fixed" = ? and ${NO_CHECK_IN} and not exists (${FIXED_SERIES_ROW}) and ${NO_FIXED_OCCURRENCE}) returning "id"`,
        params: [...UPCOMING_PENDING_PARAMS, false, SERIES, USER, true, SERIES, USER, true],
      },
      {
        sql: `delete from "event_series" where (${STANDING_SERIES_ROW} and "event_series"."fixed" = ? and ${NO_FIXED_OCCURRENCE}) returning "id"`,
        params: [SERIES, USER, false, SERIES, USER, true],
      },
    ])
  })

  // #447: a sweep between two separate DELETEs inserted occurrences the series
  // row's delete then unlinked into one-offs. One batch (one transaction) that
  // first locks the series row: a sweep's guarded claim, which UPDATEs that
  // row, waits for the batch and then finds no row; one that claimed first has
  // committed before the occurrences' DELETE runs, which then removes its rows.
  it('"delete future": one batch that locks the person, then the series row, then the two DELETEs', async () => {
    proxy.respond = ({ sql }) => (sql.startsWith('delete from "event_series"') ? [[SERIES]] : [])

    await deleteSeriesFor(USER, { id: SERIES, mode: 'deleteFuture' })

    expect(proxy.calls.map((call) => shape(call.sql).split(' (')[0])).toEqual([
      ADDED_READ,
      BATCH,
      PERSON_LOCK,
      'select "id" from "event_series" where',
      'delete from "events" where',
      LIST_AGAIN,
      'delete from "event_series" where',
    ])
    expect(proxy.calls[2]!.params).toEqual([USER])
    expect(shape(proxy.calls[3]!.sql)).toBe(
      `select "id" from "event_series" where ${OWN_SERIES_ROW} for update`,
    )
    expect(proxy.calls[3]!.params).toEqual([SERIES, USER])
  })

  it('with unlessFixed: the same batch, the lock on the caller’s own series row', async () => {
    proxy.respond = ({ sql }) => (sql.startsWith('delete from "event_series"') ? [[SERIES]] : [])

    await deleteSeriesFor(USER, { id: SERIES, mode: 'deleteFuture' }, { unlessFixed: true })

    expect(proxy.calls.map((call) => shape(call.sql).split(' (')[0])).toEqual([
      ADDED_READ,
      BATCH,
      PERSON_LOCK,
      'select "id" from "event_series" where',
      'delete from "events" where',
      LIST_AGAIN,
      'delete from "event_series" where',
    ])
    expect(proxy.calls[2]!.params).toEqual([USER])
    expect(shape(proxy.calls[3]!.sql)).toBe(
      `select "id" from "event_series" where ${OWN_SERIES_ROW} for update`,
    )
  })

  it('"keep" sends the person’s lock and the series row’s DELETE in one batch', async () => {
    proxy.respond = ({ sql }) => (sql.startsWith('delete from "event_series"') ? [[SERIES]] : [])

    await deleteSeriesFor(USER, { id: SERIES, mode: 'keep' })

    expect(proxy.calls.slice(1, 3).map((call) => shape(call.sql))).toEqual([BATCH, PERSON_LOCK])
    expect(shape(proxy.calls[3]!.sql)).toEqual(LIST_AGAIN)
    expect(proxy.calls).toHaveLength(5)
    expect(deletes()).toEqual([
      {
        sql: `delete from "event_series" where ${STANDING_SERIES_ROW} returning "id"`,
        params: [SERIES, USER],
      },
    ])
  })
})

// A create (#244, #375) plans its occurrences before it writes, from a row that
// exists only in memory, then sends that row and them as ONE batch: nothing
// else, no mark UPDATE after it and no DELETE to undo it.
describe('a create is one batch: the series row, then its occurrences (#375)', () => {
  const ANCHOR = new Date('2026-01-05T14:00:00.000Z')
  const UNTIL = new Date('2026-01-08T04:59:59.999Z')

  beforeEach(() => {
    vi.mocked(resolveSharingFor).mockResolvedValue({
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
    })
    proxy.respond = ({ sql }) =>
      sql.startsWith('insert into "event_series"') ? seriesAnswer() : []
  })

  /** The planned row's id: what both inserts must bind. */
  function plannedId(): string {
    return (vi.mocked(planSeriesGeneration).mock.calls[0]![0] as { id: string }).id
  }

  it.each([
    [
      'createSeriesFor',
      () =>
        createSeriesFor(USER, { title: 'Gym', freq: 'daily', startMinutes: 540, durationMin: 30 }),
    ],
    [
      'createDaySeriesFor',
      () =>
        createDaySeriesFor(USER, {
          title: 'Gym',
          weekdays: [1, 2, 3],
          startMinutes: 540,
          durationMin: 30,
          timeZone: 'America/New_York',
          anchorStartAt: ANCHOR.toISOString(),
          until: UNTIL.toISOString(),
        }),
    ],
  ])(
    '%s sends the two INSERTs as one batch, bound to the planned id, and nothing else',
    async (_name, create) => {
      vi.mocked(planSeriesGeneration).mockImplementationOnce(async (series) => ({
        rows: [
          {
            userId: USER,
            seriesId: series.id,
            title: 'Gym',
            startAt: new Date('2026-01-06T14:00:00.000Z'),
            endAt: new Date('2026-01-06T14:30:00.000Z'),
            status: 'pending',
          },
        ],
        generatedThrough: PLANNED_MARK,
      }))

      const result = await create()

      expect(result).toHaveProperty('data')
      const sent = proxy.calls.map((call) => shape(call.sql))
      expect(sent).toHaveLength(3)
      expect(sent[0]).toBe(BATCH)
      expect(sent[1]).toMatch(
        /^insert into "event_series" \("id", "user_id", .*\) values \(.*\) returning /,
      )
      expect(sent[2]).toMatch(/^insert into "events" /)
      const id = plannedId()
      // The row is stored under the planned id, with the mark the plan ends at.
      expect(proxy.calls[1]!.params[0]).toBe(id)
      expect(proxy.calls[1]!.params).toEqual(
        expect.arrayContaining([USER, PLANNED_MARK.toISOString()]),
      )
      expect(proxy.calls[2]!.params).toEqual(expect.arrayContaining([id, USER, 'Gym']))
    },
  )

  it('with nothing to generate, the batch holds the series row alone', async () => {
    await createSeriesFor(USER, { title: 'Gym', freq: 'daily', startMinutes: 540, durationMin: 30 })

    expect(proxy.calls.map((call) => shape(call.sql).split(' ').slice(0, 3).join(' '))).toEqual([
      BATCH,
      'insert into "event_series"',
    ])
  })

  it('stores the row with its database stamps: the insert names neither', async () => {
    await createSeriesFor(USER, { title: 'Gym', freq: 'daily', startMinutes: 540, durationMin: 30 })

    const insert = shape(proxy.calls[1]!.sql)
    // 0055's day_variants and merged_into_id and 0063's slots follow the stamps (cybond-specs#46), then 0072's two.
    expect(insert).toContain(
      '"created_at", "updated_at", "day_variants", "merged_into_id", "slots", "import_from", "import_skips") values (',
    )
    expect(insert).toMatch(/default, default, \?, \?, \?, \?, \?\) returning /)
  })
})
