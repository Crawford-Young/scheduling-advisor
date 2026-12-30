// @vitest-environment node
import { sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The edits of a series with several times a day (cybond-specs#58), as the SQL
// and values that would reach Postgres: a real drizzle query builder on the
// pg-proxy driver, as in series.sql.test.ts. What those statements do to stored
// rows is proven in tests/integration/series-slots.pg.test.ts.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/generation', () => ({ planSeriesGeneration: vi.fn() }))
vi.mock('@/server/google-import/links', () => ({ isImportedSeries: vi.fn() }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    const call = { sql, params }
    proxy.calls.push(call)
    return { rows: proxy.respond(call) }
  })
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

import { SERIES_CHANGED, SERIES_SLOTS_IMPORTED, SERIES_TIMES_CHANGED } from '@/lib/refusals'
import { NOT_ON_SERIES_DAY } from '@/lib/schemas/event-bulk'
import { SERIES_SLOT_CLASH_ERROR } from '@/lib/schemas/series'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { planSeriesGeneration } from '@/server/generation'
import { isImportedSeries } from '@/server/google-import/links'
import { zoneClock } from '@/server/zone-clock'

const USER = 'user-a'
const SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const EVENT = '22222222-2222-4222-8222-aaaaaaaaaaaa'
const NOW = new Date('2026-01-05T08:00:00.000Z')
/** A start on a zone's clock, as sent, and the offsets and instants bound for it. */
const ON_CLOCK =
  '(("events"."start_at" at time zone \'UTC\') + (?::int[])[width_bucket("events"."start_at", ?::timestamptz[])] * interval \'1 second\')'
const clockParams = (zone: string): unknown[] =>
  new PgDialect().sqlToQuery(zoneClock(zone)(sql``)).params
const STAMP = '2026-01-01 00:00:00+00'
const MONDAY = 1
const WEDNESDAY = 3
const NINE = 540
const TEN = 600
const SIX_PM = 1080
const LENGTH = 30

/** A series save whose write failed, the text the Events page shows. */
const OCCURRENCES_UPDATE_ERROR =
  "Couldn't update this series' upcoming events. Save again to retry."

const evening = { slot: 1, startMinutes: SIX_PM, durationMin: LENGTH, title: 'Evening' }

/** The stored series: Mondays and Wednesdays, 09:00 and an 18:00 "Evening". */
const STORED: Readonly<Record<string, unknown>> = {
  id: SERIES,
  user_id: USER,
  title: 'Stretch',
  visibility: 'private',
  location_visible: false,
  description_visible: false,
  tracked: false,
  fixed: false,
  details: [],
  freq: 'weekly',
  weekdays: [MONDAY, WEDNESDAY],
  start_minutes: NINE,
  duration_min: LENGTH,
  time_zone: 'UTC',
  day_variants: [],
  slots: [evening],
  generated_through: '2026-03-01 00:00:00+00',
  created_at: STAMP,
  updated_at: STAMP,
}

/** The edited occurrence: Wednesday 7 January 2026, the 18:00 one. */
const EDITED: Readonly<Record<string, unknown>> = {
  id: EVENT,
  series_id: SERIES,
  start_at: '2026-01-07 18:00:00+00',
  end_at: '2026-01-07 18:30:00+00',
  all_day: false,
  fixed: false,
  series_slot: 1,
}

/** The columns a statement answers, in order: its select list or its RETURNING. */
function answered(sql: string): string[] {
  const list = sql.startsWith('select')
    ? sql.slice('select '.length, sql.indexOf(' from '))
    : (sql.split(' returning ')[1] ?? '')
  return [...list.matchAll(/"(\w+)"(?=,|$)/g)].map((match) => match[1]!)
}

interface World {
  readonly series?: Readonly<Record<string, unknown>>
  readonly edited?: Readonly<Record<string, unknown>>
  /** The upcoming rows a weekday's rebuild reads. */
  readonly upcoming?: readonly Readonly<Record<string, unknown>>[]
  /** The highest number any of the series' events carries. */
  readonly highest?: number | null
}

/** Plays the database: one series, its edited event, and what its other events answer. */
function stores({ series, edited, upcoming = [], highest = null }: World = {}): void {
  const seriesRow: Readonly<Record<string, unknown>> = { ...STORED, ...series }
  const editedRow: Readonly<Record<string, unknown>> = { ...EDITED, ...edited }
  const rowFor = (sql: string, row: Readonly<Record<string, unknown>>): unknown[] =>
    answered(sql).map((column) => row[column] ?? null)
  proxy.respond = ({ sql }) => {
    if (sql.startsWith('select max(')) return [[highest]]
    if (/^(select .* from|update) "event_series"/.test(sql)) return [rowFor(sql, seriesRow)]
    if (sql.startsWith('select') && sql.includes(' from "events"')) {
      if (!sql.includes(' limit ')) return upcoming.map((row) => rowFor(sql, row))
      // The fixed probe of "All in series" finds no fixed row.
      return sql.includes('"events"."fixed" = ') ? [] : [rowFor(sql, editedRow)]
    }
    return sql.startsWith('update "events"') ? [rowFor(sql, editedRow)] : []
  }
}

/** Fails the batch at its commit point (`ruleWriteHeld`) with `code`. */
function refusesHeld(code: string): void {
  const answer = proxy.respond
  proxy.respond = (call) => {
    if (call.sql.includes('xmin')) throw Object.assign(new Error('refused'), { code })
    return answer(call)
  }
}

/** A statement with its numbered placeholders made one mark. */
function shape(sql: string): string {
  return sql.replaceAll(/\$\d+/g, '?')
}

function sent(start: string): Call[] {
  return proxy.calls
    .filter(({ sql }) => sql.startsWith(start))
    .map(({ sql, params }) => ({ sql: shape(sql), params }))
}

function writes(): Call[] {
  return proxy.calls.filter(({ sql }) => /^(update|insert|delete)/.test(sql))
}

/** The value the series row's UPDATE sets a jsonb column to. */
function writtenJson(column: string): unknown {
  const update = proxy.calls.find(({ sql }) => sql.startsWith('update "event_series"'))!
  const index = Number(new RegExp(`"${column}" = \\$(\\d+)`).exec(update.sql)![1]) - 1
  return JSON.parse(update.params[index] as string)
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers({ now: NOW })
  proxy.calls.length = 0
  vi.mocked(isImportedSeries).mockResolvedValue(false)
  vi.mocked(planSeriesGeneration).mockResolvedValue({ rows: [], generatedThrough: NOW })
  stores()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('updateSeriesFor on a series with several times a day', () => {
  it('numbers a new time above every one its events carry, and its variant with it', async () => {
    stores({ highest: 4 })
    const noon = { slot: 2, startMinutes: 720, durationMin: LENGTH }

    const result = await updateSeriesFor(USER, {
      id: SERIES,
      slots: [evening, noon],
      expectedSlots: [evening],
      dayVariants: [
        { weekday: MONDAY, title: 'Legs' },
        { weekday: MONDAY, slot: 2, title: 'Lunch' },
      ],
    })

    expect(result).toHaveProperty('data')
    expect(writtenJson('slots')).toEqual([evening, { ...noon, slot: 5 }])
    expect(writtenJson('day_variants')).toEqual([
      { weekday: MONDAY, title: 'Legs' },
      { weekday: MONDAY, slot: 5, title: 'Lunch' },
    ])
    const highest = sent('select max(')[0]!
    expect(highest.params).toEqual([SERIES, USER])
  })

  it('numbers it above the times the series holds when its events carry none', async () => {
    const noon = { slot: 7, startMinutes: 720, durationMin: LENGTH }

    await updateSeriesFor(USER, {
      id: SERIES,
      slots: [evening, noon],
      expectedSlots: [evening],
    })

    expect(writtenJson('slots')).toEqual([evening, { ...noon, slot: 2 }])
  })

  it('drops a removed time’s variants, and removes the rows of that time alone', async () => {
    stores({
      series: {
        day_variants: [
          { weekday: MONDAY, title: 'Legs' },
          { weekday: MONDAY, slot: 1, title: 'Late legs' },
        ],
      },
    })

    const result = await updateSeriesFor(USER, {
      id: SERIES,
      slots: [],
      expectedSlots: [evening],
    })

    expect(result).toHaveProperty('data')
    expect(writtenJson('slots')).toEqual([])
    expect(writtenJson('day_variants')).toEqual([{ weekday: MONDAY, title: 'Legs' }])
    const [removal] = sent('delete from "events"')
    expect(removal!.sql).toContain('"events"."series_slot" in (?)')
    expect(removal!.params).toContain(evening.slot)
  })

  it('drops only the weekdays a time no longer runs on from its variants', async () => {
    const wednesdays = { weekday: WEDNESDAY, slot: 1, title: 'Late arms' }
    stores({
      series: { day_variants: [{ weekday: MONDAY, slot: 1, title: 'Late legs' }, wednesdays] },
    })

    const result = await updateSeriesFor(USER, {
      id: SERIES,
      slots: [{ ...evening, weekdays: [WEDNESDAY] }],
      expectedSlots: [evening],
    })

    expect(result).toHaveProperty('data')
    expect(writtenJson('day_variants')).toEqual([wednesdays])
  })

  it('moving a time removes its rows on every day, and those past the stored end', async () => {
    stores({ series: { until: '2026-02-20 00:00:00+00' } })

    const result = await updateSeriesFor(USER, {
      id: SERIES,
      slots: [{ ...evening, startMinutes: SIX_PM + 60 }],
      expectedSlots: [evening],
    })

    expect(result).toHaveProperty('data')
    const [removal] = sent('delete from "events"')
    expect(removal!.sql).toContain('("events"."series_slot" in (?) or "events"."start_at" > ?)')
    expect(removal!.sql).not.toContain('extract(dow from ')
  })

  it('writes a time’s new title on the rows of that time alone', async () => {
    const result = await updateSeriesFor(USER, {
      id: SERIES,
      slots: [{ ...evening, title: 'Late' }],
      expectedSlots: [evening],
    })

    expect(result).toHaveProperty('data')
    const [fills, last] = [sent('update "events"').slice(0, -1), proxy.calls.at(-1)!]
    // Sharing follows the title, once every fill is written.
    expect(last.sql).toMatch(/^update "events" .* jsonb_to_recordset\(current_setting\(/)
    // One a weekday, each on the evening's rows.
    expect(fills).toHaveLength(2)
    for (const fill of fills) {
      expect(fill.sql).toContain('"events"."series_slot" = ?')
      expect(fill.params).toContain('Late')
      expect(fill.params.at(-1)).toBe(evening.slot)
    }
  })

  it('refuses times on a series Google keeps in step, writing nothing', async () => {
    vi.mocked(isImportedSeries).mockResolvedValue(true)

    const result = await updateSeriesFor(USER, {
      id: SERIES,
      slots: [evening],
      expectedSlots: [],
    })

    expect(result).toEqual({ error: SERIES_SLOTS_IMPORTED })
    expect(isImportedSeries).toHaveBeenCalledWith(USER, SERIES)
    expect(writes()).toEqual([])
  })

  it.each([
    ['a time moved', [{ ...evening, startMinutes: TEN }]],
    ['a time added', []],
    ['a time removed', [evening, { slot: 2, startMinutes: TEN, durationMin: LENGTH }]],
    ['a time limited to some weekdays', [{ ...evening, weekdays: [MONDAY] }]],
  ])('refuses times edited from a list older than %s, writing nothing', async (_, expected) => {
    const result = await updateSeriesFor(USER, {
      id: SERIES,
      title: 'Renamed',
      slots: [{ ...evening, title: 'Late' }],
      expectedSlots: expected,
    })

    expect(result).toEqual({ error: SERIES_TIMES_CHANGED })
    expect(writes()).toEqual([])
  })

  it.each([
    ['start', { startMinutes: TEN, durationMin: LENGTH }],
    ['length', { startMinutes: NINE, durationMin: LENGTH * 2 }],
  ])(
    'refuses a time typed over another %s than the stored one, writing nothing',
    async (_, expectedTime) => {
      const result = await updateSeriesFor(USER, {
        id: SERIES,
        startMinutes: TEN,
        durationMin: LENGTH,
        expectedTime,
      })

      expect(result).toEqual({ error: SERIES_CHANGED })
      expect(writes()).toEqual([])
    },
  )

  it('takes a time typed over the stored one', async () => {
    const result = await updateSeriesFor(USER, {
      id: SERIES,
      startMinutes: TEN,
      durationMin: LENGTH,
      expectedTime: { startMinutes: NINE, durationMin: LENGTH },
    })

    expect(result).toHaveProperty('data')
  })

  it('takes the same times with their keys in another order and an absent field sent undefined', async () => {
    const { title, durationMin, startMinutes, slot } = evening

    const result = await updateSeriesFor(USER, {
      id: SERIES,
      slots: [],
      expectedSlots: [{ weekdays: undefined, title, durationMin, startMinutes, slot }],
    })

    expect(result).toHaveProperty('data')
    expect(writtenJson('slots')).toEqual([])
  })

  it('refuses times sent without the list they were edited from, reading and writing nothing', async () => {
    const result = await updateSeriesFor(USER, { id: SERIES, slots: [] })

    expect(result).toMatchObject({
      error: { fieldErrors: { expectedSlots: [expect.any(String)] } },
    })
    expect(proxy.calls).toEqual([])
  })

  it.each([
    [
      'a time moved',
      { slots: [{ ...evening, startMinutes: TEN }], expectedSlots: [evening] },
      SERIES_TIMES_CHANGED,
    ],
    [
      'a time renamed',
      { slots: [{ ...evening, title: 'Late' }], expectedSlots: [evening] },
      SERIES_TIMES_CHANGED,
    ],
    ['the own start moved, no times sent', { startMinutes: TEN }, SERIES_CHANGED],
    ['the weekdays alone changed, no times sent', { weekdays: [MONDAY] }, SERIES_CHANGED],
    [
      'a day variant renamed, no times sent',
      { dayVariants: [{ weekday: MONDAY, title: 'Legs' }] },
      SERIES_CHANGED,
    ],
  ])('answers a rule changed between the read and the write: %s', async (_, fields, error) => {
    refusesHeld('22012')

    expect(await updateSeriesFor(USER, { id: SERIES, ...fields })).toEqual({ error })
  })

  it('answers any other failed write of times as a failure to retry', async () => {
    refusesHeld('40001')

    const result = await updateSeriesFor(USER, {
      id: SERIES,
      slots: [{ ...evening, startMinutes: TEN }],
      expectedSlots: [evening],
    })

    expect(result).toEqual({ error: OCCURRENCES_UPDATE_ERROR })
  })

  it('does not compare the times on a save that sends none', async () => {
    const result = await updateSeriesFor(USER, {
      id: SERIES,
      title: 'Renamed',
      expectedSlots: [],
    })

    expect(result).toHaveProperty('data')
  })
})

describe('a save over the own plans of two times of one weekday', () => {
  const plan = (holdSec: number) => ({
    id: 'ex',
    kind: 'exercise',
    shared: false,
    plan: {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: [
            { id: 'plank', name: 'Plank', dose: { kind: 'hold', holds: 3, holdSec }, cues: [] },
          ],
        },
      ],
    },
  })
  const both = [
    { weekday: MONDAY, details: [plan(30)] },
    { weekday: MONDAY, slot: 1, details: [plan(45)] },
  ]
  const keys = (...slots: number[]): string =>
    JSON.stringify(slots.map((slot) => ({ weekday: MONDAY, slot })))

  /** The series row's UPDATE, its SET and its WHERE, each with the values it is sent. */
  async function saved(dayVariants: readonly unknown[]): Promise<{ set: Call; where: Call }> {
    stores({ series: { day_variants: both } })
    expect(await updateSeriesFor(USER, { id: SERIES, dayVariants })).toHaveProperty('data')
    const { sql, params } = sent('update "event_series"')[0]!
    const cut = sql.search(/ where \(*"event_series"/)
    const count = sql.slice(0, cut).split('?').length - 1
    return {
      set: { sql: sql.slice(0, cut), params: params.slice(0, count) },
      where: { sql: sql.slice(cut), params: params.slice(count) },
    }
  }

  it('lets a check-in step either plan while the save leaves both alone', async () => {
    const { set, where } = await saved(both.map((variant) => ({ ...variant, title: 'Core' })))

    expect(where.params).toContain(keys(0, 1))
    // Each is written back with the blocks the row holds for its own time.
    expect(set.params).toContain(keys(0, 1))
    expect(set.sql).toContain(
      `coalesce(kept.own -> 'slot', ?::jsonb) = coalesce(part.value -> 'slot', ?::jsonb)`,
    )
  })

  it.each([
    { changed: 0, left: 1 },
    { changed: 1, left: 0 },
  ])('holds the plan it changes at time $changed to what was read', async ({ changed, left }) => {
    const { set, where } = await saved(
      both.map((each, index) => (index === changed ? { ...each, details: [plan(60)] } : each)),
    )

    for (const { params } of [set, where]) {
      expect(params).toContain(keys(left))
      expect(params).not.toContain(keys(changed))
      expect(params).not.toContain(keys(0, 1))
    }
  })
})

describe('"All in series" on a series with several times a day', () => {
  it('reads each row at its own time, and moves every time by the same minutes', async () => {
    const result = await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT,
      startAt: '2026-01-07T19:00:00.000Z',
      endAt: '2026-01-07T19:30:00.000Z',
    })

    expect(result).toEqual({ data: { count: 1 } })
    const [move] = sent('update "events"')
    expect(move!.sql).toContain(
      '(CASE "events"."series_slot" WHEN ?::int THEN ?::int ELSE ?::int END)',
    )
    expect(move!.params.join()).toContain([evening.slot, SIX_PM, NINE].join())
    expect(writtenJson('slots')).toEqual([{ ...evening, startMinutes: SIX_PM + 60 }])
  })

  it('reads a row of any of three times at its own', async () => {
    const noon = { slot: 4, startMinutes: 720, durationMin: LENGTH }
    stores({ series: { slots: [evening, noon] } })

    await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT,
      startAt: '2026-01-07T19:00:00.000Z',
      endAt: '2026-01-07T19:30:00.000Z',
    })

    const [move] = sent('update "events"')
    expect(move!.sql).toContain(
      '(CASE "events"."series_slot" WHEN ?::int THEN ?::int WHEN ?::int THEN ?::int ELSE ?::int END)',
    )
    expect(move!.params.join()).toContain([evening.slot, SIX_PM, noon.slot, 720, NINE].join())
    expect(writtenJson('slots')).toEqual([
      { ...evening, startMinutes: SIX_PM + 60 },
      { ...noon, startMinutes: 780 },
    ])
  })

  it('keeps a title a time or its weekday has of its own', async () => {
    // Edited: the series' own time on a Wednesday, which has no title of its own.
    stores({
      series: { day_variants: [{ weekday: MONDAY, title: 'Legs' }] },
      edited: {
        start_at: '2026-01-07 09:00:00+00',
        end_at: '2026-01-07 09:30:00+00',
        series_slot: 0,
      },
    })

    const result = await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT,
      fields: { title: 'Mobility' },
    })

    expect(result).toEqual({ data: { count: 1 } })
    const [fill] = sent('update "events"')
    const own = `extract(dow from ${ON_CLOCK}) = ?`
    expect(fill!.sql).toContain(
      [
        `"title" = CASE WHEN (${own} and "events"."series_slot" = ?) THEN "events"."title"`,
        'WHEN "events"."series_slot" = ? THEN "events"."title" ELSE ? END',
      ].join(' '),
    )
    expect(fill!.params).toEqual(
      expect.arrayContaining([...clockParams('UTC'), MONDAY, 0, evening.slot]),
    )
  })
  it('drops the own title of the edited time, and of each day that has the same one', async () => {
    const legs = { weekday: MONDAY, title: 'Legs' }
    const day = { weekday: MONDAY, slot: 1, title: 'Evening', description: 'Slow' }
    const late = { weekday: WEDNESDAY, slot: 1, title: 'Late' }
    stores({
      series: { day_variants: [legs, day, late] },
      edited: { start_at: '2026-01-05 18:00:00+00', end_at: '2026-01-05 18:30:00+00' },
    })

    await updateSeriesOccurrencesFor(USER, { eventId: EVENT, fields: { title: 'Mobility' } })

    const untitled = { slot: 1, startMinutes: SIX_PM, durationMin: LENGTH }
    expect(writtenJson('slots')).toEqual([untitled])
    expect(writtenJson('day_variants')).toEqual([
      legs,
      { weekday: MONDAY, slot: 1, description: 'Slow' },
      late,
    ])
  })

  it('names a row kept from a removed time in a series with one time a day again', async () => {
    stores({
      series: { slots: [], day_variants: [{ weekday: WEDNESDAY, title: 'Legs' }] },
      edited: { series_slot: 7 },
    })

    await updateSeriesOccurrencesFor(USER, { eventId: EVENT, fields: { title: 'Mobility' } })

    // Only the series' own time on a Wednesday keeps "Legs", not every Wednesday row.
    const own = `extract(dow from ${ON_CLOCK}) = ?`
    expect(sent('update "events"')[0]!.sql).toContain(
      `"title" = CASE WHEN (${own} and "events"."series_slot" = ?) THEN "events"."title" ELSE ? END`,
    )
  })

  it('changes no title a row kept from a removed time stands beside', async () => {
    stores({
      series: { day_variants: [{ weekday: WEDNESDAY, title: 'Legs' }] },
      edited: { series_slot: 7 },
    })

    await updateSeriesOccurrencesFor(USER, { eventId: EVENT, fields: { title: 'Mobility' } })

    const [write] = sent('update "event_series"')
    expect(write!.sql).toContain('"title" = ?')
    expect(write!.sql.split(' where ')[0]).not.toMatch(/"slots" =|"day_variants" =/)
  })
})

describe('"Every <Weekday>" on a series with several times a day', () => {
  const moveTo = (start: string, end: string) =>
    updateSeriesDayFor(USER, { eventId: EVENT, startAt: start, endAt: end })

  it('stores the variant under the edited time, and rebuilds that time’s rows alone', async () => {
    const result = await moveTo('2026-01-07T19:00:00.000Z', '2026-01-07T19:30:00.000Z')

    expect(result).toEqual({ data: { weekday: WEDNESDAY } })
    expect(writtenJson('day_variants')).toEqual([
      { weekday: WEDNESDAY, slot: evening.slot, startMinutes: SIX_PM + 60 },
    ])
    const [removal] = sent('delete from "events"')
    expect(removal!.sql).toContain('extract(dow from ')
    expect(removal!.sql).toContain('"events"."series_slot" in (?)')
    expect(removal!.params).toEqual(expect.arrayContaining([WEDNESDAY, evening.slot]))
  })

  it('rebuilds that weekday alone beside a row of a time the day has not', async () => {
    const stray = { ...EDITED, start_at: '2026-01-14 12:00:00+00', series_slot: 9 }
    stores({ upcoming: [EDITED, stray] })

    const result = await moveTo('2026-01-07T19:00:00.000Z', '2026-01-07T19:30:00.000Z')

    expect(result).toEqual({ data: { weekday: WEDNESDAY } })
    expect(sent('delete from "events"')[0]!.sql).toContain('extract(dow from ')
    expect(sent('delete from "events"')[0]!.sql).toContain('"events"."series_slot" in (?)')
  })

  it('refuses the start another time of that day has, writing nothing', async () => {
    expect(await moveTo('2026-01-07T09:00:00.000Z', '2026-01-07T09:30:00.000Z')).toEqual({
      error: SERIES_SLOT_CLASH_ERROR,
    })
    expect(writes()).toEqual([])
  })

  it('refuses a row kept from a time the series no longer has, writing nothing', async () => {
    stores({ edited: { series_slot: 9 } })

    expect(await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Late' })).toEqual({
      error: NOT_ON_SERIES_DAY,
    })
    expect(writes()).toEqual([])
  })

  it('takes the series’ title as no title of a time that has none itself', async () => {
    const untitled = { slot: 1, startMinutes: SIX_PM, durationMin: LENGTH }
    stores({
      series: {
        slots: [untitled],
        day_variants: [{ weekday: WEDNESDAY, slot: 1, title: 'Late', startMinutes: TEN * 2 }],
      },
    })

    await updateSeriesDayFor(USER, { eventId: EVENT, title: 'Stretch' })

    expect(writtenJson('day_variants')).toEqual([
      { weekday: WEDNESDAY, slot: 1, startMinutes: TEN * 2 },
    ])
  })
})
