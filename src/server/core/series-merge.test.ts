// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Merging series (cybond-specs#57), as the SQL that would reach Postgres:
// every statement of the preview, the merge and its Undo binds the caller, the
// guards lead each batch, and a refused guard answers in words. The core runs
// over a real drizzle query builder on the pg-proxy driver, as
// src/server/core/series.sql.test.ts does; `respond` plays the database. The
// rows themselves are proved against Postgres in
// tests/integration/series-merge.pg.test.ts. Invented fixtures only.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const BATCH = vi.hoisted(() => '-- batch')

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
  /** What the batch itself rejects with, unwrapped, as neon-http's transaction does. */
  batchError: null as Error | null,
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/generation', () => ({
  planSeriesGeneration: vi.fn(),
  storedOptionsOf: vi.fn(async () => () => ({ sharingChoices: [] })),
}))
// The import's part is held on Postgres: tests/integration/series-merge-google.pg.test.ts.
vi.mock('@/server/google-import/merge-links', async () => {
  const { sql } = await import('drizzle-orm')
  return {
    followedSeries: vi.fn(),
    linksMark: () => sql`null`,
    keepLinks: () => Promise.resolve(),
    markTakenIn: () => Promise.resolve(),
    unmarkTakenIn: () => Promise.resolve(),
    takeOffImport: () => [],
    backOnImport: () => [],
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
    if (proxy.batchError !== null) throw proxy.batchError
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

import { getTableColumns, sql } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { revalidatePath } from 'next/cache'
import { eventSeries, seriesMerges } from '@/db/schema'
import { NOT_FOUND } from '@/lib/refusals'
import { planSeriesMerge, type MergeSourceRow } from '@/lib/series-merge'
import {
  mergeSeriesFor,
  previewSeriesMergeFor,
  SERIES_MERGE_STALE,
  SERIES_MERGE_UNDO_CLOSED,
  SERIES_MERGE_UNDO_MOVED,
  SERIES_MERGE_UNDO_REBUILT,
  undoableMergesFor,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { planSeriesGeneration, storedOptionsOf } from '@/server/generation'
import { followedSeries } from '@/server/google-import/merge-links'
import { zoneClock } from '@/server/zone-clock'

const USER = 'user-a'
const PUSH = 'aaaaaaaa-0000-4000-8000-000000000001'
const PULL = 'aaaaaaaa-0000-4000-8000-000000000002'
const TARGET = 'aaaaaaaa-0000-4000-8000-000000000003'
const MERGE = 'aaaaaaaa-0000-4000-8000-000000000004'
const MOVED = 'aaaaaaaa-0000-4000-8000-000000000005'
const MADE = 'aaaaaaaa-0000-4000-8000-000000000006'
const KEPT = 'aaaaaaaa-0000-4000-8000-000000000007'
const NOW = new Date('2026-03-02T12:00:00.000Z')
/** A start on a zone's clock, as sent, and the offsets and instants bound for it. */
const ON_CLOCK =
  '(("events"."start_at" at time zone \'UTC\') + (?::int[])[width_bucket("events"."start_at", ?::timestamptz[])] * interval \'1 second\')'
const clockParams = (zone: string): unknown[] =>
  new PgDialect().sqlToQuery(zoneClock(zone)(sql``)).params
const MARK = new Date('2026-04-27T12:00:00.000Z')
const LATER = new Date('2026-09-01T00:00:00.000Z')
const STAMP = '2026-03-01 00:00:00'
const MERGED_AT = new Date('2026-03-01T00:00:00.000Z')
const MONDAY = 1
const TUESDAY = 2
const START = 540
/** A past Monday, 09:00 UTC. */
const PAST_MONDAY = '2026-02-23T09:00:00.000Z'
/** Two Tuesdays and a Monday the merged series made since, past the merge's mark. */
const NEXT_TUESDAY = '2026-04-28T09:00:00.000Z'
const LATE_TUESDAY = '2026-05-05T09:00:00.000Z'
const LATE_MONDAY = '2026-05-04T09:00:00.000Z'
/** The merged series' own mark by the time it is undone. */
const THROUGH = new Date('2026-05-11T12:00:00.000Z')
const NO_CHECK_IN =
  'not exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")'
/** A merged event's title, notes, sharing, blocks and whether it was edited, as Undo reads them. */
const UNEDITED = ['Gym', null, 'private', false, false, [], false]
/** Where a row Undo reads has its blocks. */
const BLOCKS_AT = 13
/** What Undo read of the merged series' events, as its fingerprint. */
const FINGERPRINT = 'fingerprint-as-read'
const MARKER_MESSAGE = (marker: string): string =>
  `invalid input syntax for type integer: "${marker}"`

type Row = Record<string, unknown>

function sourceRow(overrides: Row = {}): Row {
  return {
    id: PUSH,
    userId: USER,
    title: 'Gym - push',
    description: null,
    location: null,
    color: null,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null,
    details: [],
    fixed: false,
    remindMinutesBefore: null,
    usesGear: false,
    freq: 'weekly',
    weekdays: [MONDAY],
    startMinutes: START,
    durationMin: 30,
    timeZone: 'UTC',
    until: null,
    generatedThrough: MARK.toISOString(),
    importOffsetMin: 0,
    createdAt: STAMP,
    updatedAt: STAMP,
    dayVariants: [],
    slots: [],
    mergedIntoId: null,
    ...overrides,
  }
}

const push = (overrides: Row = {}): Row => sourceRow(overrides)
const pull = (overrides: Row = {}): Row =>
  sourceRow({ id: PULL, title: 'Gym - pull', weekdays: [TUESDAY], ...overrides })

/** A rule no weekday stands for. */
const MONTHLY = { freq: 'monthly', weekdays: null, dayOfMonth: 5 }
const PRIVATE = { visibility: 'private', locationVisible: false, descriptionVisible: false }

/** Rows as the driver answers them: a value per column, in `columns` order. */
function answer(columns: object, rows: readonly Row[]): unknown[][] {
  return rows.map((row) => Object.keys(columns).map((column) => row[column] ?? null))
}

const seriesRows = (rows: readonly Row[]): unknown[][] => answer(getTableColumns(eventSeries), rows)

/** A statement with its numbered placeholders made one mark. */
function shape(sql: string): string {
  return sql.replaceAll(/\$\d+/g, '?')
}

/** The statements of the batch, in order. */
function batched(): Call[] {
  const start = proxy.calls.findIndex((call) => call.sql === BATCH)
  return start === -1 ? [] : proxy.calls.slice(start + 1)
}

function guardRefusal(marker: string): Error {
  return Object.assign(new Error(MARKER_MESSAGE(marker)), { code: '22P02' })
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.useFakeTimers({ now: NOW })
  proxy.calls.length = 0
  proxy.batchError = null
  proxy.respond = () => []
  vi.mocked(followedSeries).mockResolvedValue(new Set())
  vi.mocked(planSeriesGeneration).mockResolvedValue({ rows: [], generatedThrough: MARK })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('previewSeriesMergeFor', () => {
  it('reads only the caller’s series and counts only their untouched upcoming events', async () => {
    proxy.respond = ({ sql }) => {
      if (sql.includes('from "event_series"')) return seriesRows([pull(), push()])
      if (sql.startsWith('select count(*)')) return [[4, 1]]
      return []
    }

    const result = await previewSeriesMergeFor(USER, { seriesIds: [PUSH, PULL] })

    expect(result).toMatchObject({
      data: { name: 'Gym', baseTitle: 'Gym - push', moving: 4, fixedMoving: 1, refusals: [] },
    })
    const [read, counted] = proxy.calls
    expect(shape(read!.sql)).toContain(
      'where ("event_series"."user_id" = ? and "event_series"."id" in (?, ?))',
    )
    expect(read!.params).toEqual([USER, PUSH, PULL])
    expect(shape(counted!.sql)).toContain(
      `where ("events"."user_id" = ? and "events"."series_id" in (?, ?) and "events"."status" = ? and "events"."start_at" > ? and ${NO_CHECK_IN})`,
    )
    expect(counted!.params).toEqual([USER, PUSH, PULL, 'pending', NOW.toISOString()])
    expect(followedSeries).toHaveBeenCalledWith(USER, [PUSH, PULL])
  })

  it('tells the merged sharing: the strictest source’s, and whether the sources differ', async () => {
    proxy.respond = ({ sql }) => {
      if (sql.includes('from "event_series"')) {
        return seriesRows([
          push({ visibility: 'public', locationVisible: true, descriptionVisible: true }),
          pull({ visibility: 'friends', locationVisible: true, descriptionVisible: false }),
        ])
      }
      if (sql.startsWith('select count(*)')) return [[0, 0]]
      return []
    }

    const result = await previewSeriesMergeFor(USER, { seriesIds: [PUSH, PULL] })

    expect(result).toMatchObject({
      data: {
        sharing: {
          visibility: 'friends',
          locationVisible: true,
          descriptionVisible: false,
          mixed: true,
        },
      },
    })
  })

  it('answers Not found when a series is missing or someone else’s', async () => {
    proxy.respond = () => seriesRows([push()])

    expect(await previewSeriesMergeFor(USER, { seriesIds: [PUSH, PULL] })).toEqual({
      error: NOT_FOUND,
    })
  })

  it('refuses fewer than two series, a repeated one, or a stray field', async () => {
    for (const input of [
      { seriesIds: [PUSH] },
      { seriesIds: [PUSH, PUSH] },
      { seriesIds: [PUSH, PULL], userId: 'user-b' },
    ]) {
      expect(await previewSeriesMergeFor(USER, input)).toHaveProperty('error.formErrors')
    }
    expect(proxy.calls).toEqual([])
  })
})

describe('mergeSeriesFor', () => {
  function mergeable(rows: readonly Row[] = [push(), pull()]): void {
    proxy.respond = ({ sql }) => {
      if (sql.startsWith('select') && sql.includes('from "event_series"')) {
        return seriesRows(rows)
      }
      if (sql.startsWith('with "ended"')) return [[null]]
      return []
    }
  }

  it('writes one batch, the guard after the new series, every row bound to the caller', async () => {
    mergeable()

    const result = await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: ' Gym ' })

    expect(result).toEqual({ data: { seriesId: expect.any(String), mergeId: expect.any(String) } })
    const { seriesId, mergeId } = (result as { data: { seriesId: string; mergeId: string } }).data
    const statements = batched()
    expect(statements.map((call) => call.sql.slice(0, 28))).toEqual([
      'select "id" from "users" whe',
      'insert into "event_series" (',
      'with "ended" as (update "eve',
      'select (case when null is no',
      'insert into "series_merges" ',
      'insert into "series_merge_ev',
      'select "id" from "events" wh',
      'update "series_merges" set "',
      'update "events" set "series_',
      'insert into "goal_series_lin',
    ])
    for (const call of statements) expect(call.params).toContain(USER)
    const [, insert, guard, , record, reparent, lock, keep, move, links] = statements
    expect(insert!.params).toEqual(expect.arrayContaining([seriesId, 'Gym', MARK.toISOString()]))
    expect(shape(guard!.sql)).toContain(
      `where ("event_series"."user_id" = ? and "event_series"."merged_into_id" is null and (("event_series"."id" = ? and date_trunc('milliseconds', "event_series"."updated_at") is not distinct from ?::timestamp and date_trunc('milliseconds', "event_series"."generated_through") is not distinct from ?::timestamp with time zone) or (`,
    )
    expect(guard!.sql).toContain(`'series_merge_stale'`)
    expect(guard!.params).toEqual(
      expect.arrayContaining([seriesId, NOW.toISOString(), PUSH, PULL, 2]),
    )
    expect(record!.params).toEqual(expect.arrayContaining([mergeId, seriesId, USER]))
    expect(shape(reparent!.sql)).toContain(
      `from "events" where ("events"."user_id" = ? and "events"."series_id" in (?, ?) and "events"."status" = ? and "events"."start_at" > ? and ${NO_CHECK_IN})`,
    )
    const moved = `where ("events"."user_id" = ? and "events"."id" in (select "event_id" from "series_merge_events" where ("series_merge_events"."merge_id" = ? and "series_merge_events"."kind" = ?)))`
    // The moved events locked, then their sharing kept, then the move with the stricter one.
    expect(shape(lock!.sql)).toContain(`${moved} order by "events"."id" asc for update`)
    expect(keep!.sql).toContain(`'sharingBefore', coalesce(`)
    expect(shape(keep!.sql)).toContain(
      'where ("series_merges"."id" = ? and "series_merges"."user_id" = ?)',
    )
    expect(keep!.params).toEqual([USER, mergeId, 'reparented', mergeId, USER])
    expect(shape(move!.sql)).toContain(moved)
    expect(shape(move!.sql)).toContain('"location_visible" = "events"."location_visible" and ?')
    expect(move!.sql).toContain(`array['public', 'friends', 'busy', 'private']`)
    expect(move!.sql).not.toContain('"updated_at"')
    expect(move!.params).toEqual([seriesId, 'private', false, false, USER, mergeId, 'reparented'])
    expect(shape(links!.sql)).toContain(
      'where ("goal_series_links"."user_id" = ? and "goal_series_links"."series_id" in (?, ?)) on conflict do nothing',
    )
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('writes the rows a source generated behind the others owes onto the merged series', async () => {
    mergeable()
    vi.mocked(planSeriesGeneration).mockImplementation(async (series) => ({
      rows:
        series.id === PULL
          ? [
              {
                userId: USER,
                seriesId: PULL,
                title: 'Gym - pull',
                startAt: new Date(NEXT_TUESDAY),
                endAt: new Date(NEXT_TUESDAY),
                seriesSlot: 0,
                visibility: 'public',
              },
            ]
          : [],
      generatedThrough: MARK,
    }))

    const result = await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' })

    const { seriesId, mergeId } = (result as { data: { seriesId: string; mergeId: string } }).data
    expect(planSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ id: PULL }),
      NOW,
      {
        from: NOW,
        to: new Date(MARK.getTime() + 1),
      },
      { sharingChoices: [] },
    )
    const [events, records] = batched().slice(-2)
    expect(events!.sql).toMatch(/^insert into "events"/)
    expect(events!.params).toEqual(expect.arrayContaining([USER, seriesId, 'Gym - pull']))
    expect(events!.params).not.toContain(PULL)
    // The merged series' sharing, not the source's own.
    expect(events!.params).toContain('private')
    expect(events!.params).not.toContain('public')
    expect(records!.sql).toMatch(/^insert into "series_merge_events"/)
    expect(records!.params).toEqual(expect.arrayContaining([mergeId, PULL, 'inserted']))
  })

  it('writes one of them beside a moved session no more shared than that one', async () => {
    mergeable([push({ visibility: 'public' }), pull({ visibility: 'public' })])
    const at = (startAt: string): Row => ({
      userId: USER,
      seriesId: PULL,
      startAt: new Date(startAt),
      endAt: new Date(startAt),
      seriesSlot: 0,
      details: [],
    })
    const standing = { locationVisible: true, descriptionVisible: true, details: [] }
    vi.mocked(planSeriesGeneration).mockImplementation(async (series) => ({
      rows: series.id === PULL ? ([NEXT_TUESDAY, LATE_TUESDAY].map(at) as never) : [],
      generatedThrough: MARK,
      beside: new Map([[Date.parse(LATE_TUESDAY), [{ ...standing, visibility: 'friends' }]]]),
    }))

    expect(await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' })).toHaveProperty(
      'data',
    )

    const [events] = batched().slice(-2)
    expect(events!.params.filter((value) => value === 'public' || value === 'friends')).toEqual([
      'public',
      'friends',
    ])
  })

  // cybond-specs#58: Pull shares Push's Monday, so there it is an extra time,
  // numbered above the highest number the sources' events have (4).
  it('moves the events of a time that becomes an extra one onto its new number', async () => {
    mergeable([push(), pull({ weekdays: [MONDAY, TUESDAY], startMinutes: START + 60 })])
    const respond = proxy.respond
    proxy.respond = (call) => (call.sql.includes('max(') ? [[4]] : respond(call))

    expect(await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' })).toHaveProperty(
      'data',
    )

    const highest = proxy.calls.find((call) => call.sql.includes('max('))
    expect(highest!.params).toEqual([USER, PUSH, PULL])
    const [, insert] = batched()
    const move = batched().find((call) => call.sql.includes('"series_slot" = case'))
    expect(insert!.params).toContain(
      JSON.stringify([
        {
          slot: 5,
          startMinutes: START + 60,
          durationMin: 30,
          title: 'Gym - pull',
          weekdays: [MONDAY],
        },
      ]),
    )
    expect(shape(move!.sql)).toContain(
      '"series_slot" = case when ("events"."series_id" = ? and "events"."series_slot" = ? and ' +
        `extract(dow from ${ON_CLOCK})::int <> ?) then ?::smallint ` +
        'else "events"."series_slot" end',
    )
    // After the merged series' id and its sharing, which every moved event is held to.
    const at = move!.params.indexOf(PULL)
    expect(move!.params.slice(at, at + 6)).toEqual([PULL, 0, ...clockParams('UTC'), TUESDAY, 5])
  })

  // cybond-specs#46: only a source looser than the merged series has any to hold.
  it('holds the upcoming events added to a looser source to the merged sharing, and marks them', async () => {
    mergeable([push(), pull({ visibility: 'public' })])

    expect(await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' })).toHaveProperty(
      'data',
    )

    const statements = batched()
    const held = statements.filter((call) =>
      /^update "events" set "visibility" .*"add"\."target_series_id" in/.test(shape(call.sql)),
    )
    expect(held).toHaveLength(1)
    expect(held[0]!.params).toContain(PULL)
    expect(held[0]!.params).not.toContain(PUSH)
    expect(held[0]!.params.slice(0, 3)).toEqual(['private', false, false])
    const mark = statements[statements.indexOf(held[0]!) + 1]!
    expect(shape(mark.sql)).toMatch(/^update "series_merges" set "sources" = .*sharingSet/)
    expect(mark.params).toContain(PULL)
  })

  it('lists the sessions of a series kept aside instead of moving them in', async () => {
    mergeable([push(), pull(MONTHLY)])

    const result = await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' })

    const { seriesId, mergeId } = (result as { data: { seriesId: string; mergeId: string } }).data
    const statements = batched()
    const at = statements.findIndex((call) => call.sql.startsWith('insert into "series_merges"'))
    const [record, , list, listed] = statements.slice(at)
    const sources = JSON.parse(
      record!.params.find((param) => String(param).startsWith('[{')) as string,
    ) as readonly Row[]
    const listId = sources[1]!.listedBy
    expect(sources.map((source) => source.listedBy)).toEqual([undefined, listId])
    expect(list!.params).toEqual(expect.arrayContaining([listId, USER, seriesId, false]))
    expect(shape(listed!.sql)).toContain(
      'where ("series_merge_events"."merge_id" = ? and "series_merge_events"."from_series_id" in (?))',
    )
    expect(listed!.params).toEqual([listId, mergeId, PULL])
    const move = statements.find((call) => call.sql.startsWith('update "events" set "series_id"'))!
    expect(shape(move.sql)).toContain(
      'set "series_id" = case when "events"."series_id" in (?) then null else ?::uuid end',
    )
    expect(move.params.slice(0, 2)).toEqual([PULL, seriesId])
    // None of its days is caught up on: the merged series makes no more of them.
    expect(vi.mocked(planSeriesGeneration).mock.calls.map(([row]) => row.id)).toEqual([PUSH])
  })

  it('makes no session at a time another series starts together with', async () => {
    mergeable([push(), pull({ weekdays: [MONDAY] })])
    const row = { userId: USER, title: 'Gym', startAt: new Date(LATE_MONDAY), seriesSlot: 0 }
    vi.mocked(planSeriesGeneration).mockImplementation(async (series) => ({
      rows: [{ ...row, ...PRIVATE, endAt: row.startAt, seriesId: series.id }] as never,
      generatedThrough: MARK,
    }))

    const result = await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' })

    expect(result).toHaveProperty('data')
    const made = batched().filter((call) =>
      call.sql.startsWith('insert into "series_merge_events"'),
    )
    // The merge's records of what it moved, then of the one session it made.
    expect(made).toHaveLength(2)
    expect(made[1]!.params.slice(2)).toEqual([PUSH, 'inserted'])
  })

  it('answers the refusals in words and writes nothing', async () => {
    proxy.respond = ({ sql }) =>
      sql.includes('from "event_series"')
        ? seriesRows([push(), pull({ mergedIntoId: TARGET })])
        : []

    expect(await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' })).toEqual({
      error: '“Gym - pull” is already merged into another series.',
    })
    expect(batched()).toEqual([])
  })

  it('answers Not found for a series that is not the caller’s, and refuses a blank name', async () => {
    proxy.respond = () => seriesRows([push()])

    expect(await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' })).toEqual({
      error: NOT_FOUND,
    })
    expect(await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: '  ' })).toHaveProperty(
      'error.fieldErrors.title',
    )
  })

  it('answers a refused guard as a change in between, and throws any other failure', async () => {
    mergeable()
    const respond = proxy.respond
    proxy.respond = (call) => {
      if (call.sql.startsWith('with "ended"')) throw guardRefusal('series_merge_stale')
      return respond(call)
    }

    expect(await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' })).toEqual({
      error: SERIES_MERGE_STALE,
    })
    expect(revalidatePath).not.toHaveBeenCalled()

    proxy.respond = (call) => {
      if (call.sql.startsWith('with "ended"')) throw guardRefusal('another_marker')
      return respond(call)
    }
    await expect(
      mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' }),
    ).rejects.toBeDefined()
  })
})

const sources = [
  { seriesId: PUSH, untilBefore: LATER.toISOString(), updatedAtBefore: STAMP },
  { seriesId: PULL, untilBefore: LATER.toISOString(), updatedAtBefore: STAMP },
]

/** The merged series the merge of `rows` writes. */
function targetOf(rows: readonly Row[], overrides: Row = {}): Row {
  const { target } = planSeriesMerge(rows as unknown as MergeSourceRow[], 'Gym')
  return { ...target, id: TARGET, userId: USER, createdAt: STAMP, updatedAt: STAMP, ...overrides }
}

describe('undoSeriesMergeFor', () => {
  interface Stored {
    readonly merge?: Row | null
    readonly target?: Row | null
    readonly sources?: readonly Row[]
  }

  function stored({ merge, target, sources: rows }: Stored = {}): void {
    const restored = [push({ until: LATER }), pull({ until: LATER })]
    const merged = rows ?? [
      push({ until: NOW, mergedIntoId: TARGET }),
      pull({ until: NOW, mergedIntoId: TARGET }),
    ]
    const mergeRow =
      merge === null
        ? []
        : [
            {
              id: MERGE,
              userId: USER,
              targetSeriesId: TARGET,
              targetCreated: true,
              sources,
              mergedAt: STAMP,
              ...merge,
            },
          ]
    proxy.respond = ({ sql }) => {
      if (sql.startsWith('select') && sql.includes('from "series_merges"')) {
        return answer(getTableColumns(seriesMerges), mergeRow)
      }
      if (sql.startsWith('select') && sql.includes('from "event_series"')) {
        if (sql.includes(' in (')) return seriesRows(merged)
        return target === null ? [] : seriesRows([target ?? targetOf(restored)])
      }
      if (sql.startsWith('select') && sql.includes('left join "series_merge_events"')) {
        return [
          [
            MOVED,
            NEXT_TUESDAY,
            null,
            'pending',
            false,
            0,
            'reparented',
            PULL,
            ...UNEDITED,
            FINGERPRINT,
          ],
          [MADE, NEXT_TUESDAY, null, 'pending', false, 0, null, null, ...UNEDITED, FINGERPRINT],
          [KEPT, LATE_MONDAY, null, 'completed', true, 0, null, null, ...UNEDITED, FINGERPRINT],
        ]
      }
      if (sql.startsWith('with "claimed"')) return [[null]]
      return []
    }
  }

  it('moves each event back, then its check-ins, deletes the rest, restores the sources', async () => {
    stored()

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toEqual({
      data: { seriesIds: [PUSH, PULL] },
    })

    const statements = batched()
    expect(statements.map((call) => shape(call.sql).slice(0, 40))).toEqual([
      'select "id" from "users" where "users"."',
      'select "id" from "event_series" where ("',
      'select "id" from "events" where ("events',
      'with "claimed" as (update "series_merges',
      'update "events" set "series_id" = ? wher',
      'update "events" set "series_id" = ? wher',
      'update "check_ins" set "series_id" = "ev',
      'update "check_ins" set "series_id" = ? w',
      'delete from "events" where (("events"."u',
      'update "event_series" set "until" = ?, "',
      'update "event_series" set "until" = ?, "',
      'delete from "goal_series_links" where ("',
      'insert into "goal_series_links" ("goal_i',
      'update "series_merges" set "target_serie',
      'delete from "event_series" where ("event',
    ])
    for (const call of statements) expect(call.params).toContain(USER)
    const [
      ,
      seriesLock,
      lock,
      guard,
      toPull,
      toPush,
      ,
      orphans,
      removed,
      restorePush,
      restorePull,
    ] = statements
    // The merged series' row is locked first, in the order a generation claim
    // and a series edit take it (the row, then its events): an in-flight claim
    // commits before the guard reads, and an edit waits instead of deadlocking.
    expect(shape(seriesLock!.sql)).toBe(
      'select "id" from "event_series" where ("event_series"."id" = ? and "event_series"."user_id" = ?) for update',
    )
    expect(seriesLock!.params).toEqual([TARGET, USER])
    // Then its events, so none changes between the guard and the end.
    expect(shape(lock!.sql)).toBe(
      'select "id" from "events" where ("events"."user_id" = ? and "events"."series_id" = ?) order by "events"."id" for update',
    )
    expect(lock!.params).toEqual([USER, TARGET])
    // The goal links follow what the merged series holds now: one it lost
    // leaves every source, one it gained goes to each in ONE statement (a
    // later statement of the batch would see the first source's new link),
    // all the caller's own.
    const [lost, gained] = statements.slice(-4, -2)
    expect(shape(lost!.sql)).toContain('not exists')
    expect(lost!.params).toEqual([USER, PUSH, PULL, USER, TARGET])
    expect(shape(gained!.sql)).toContain('not exists')
    expect(shape(gained!.sql)).toMatch(/on conflict do nothing$/)
    expect(gained!.params).toEqual([USER, PUSH, PULL, USER, TARGET, USER, PUSH, PULL])
    // The events added to the merged series itself go on under the source that lent its base.
    const relisted = statements.at(-2)!
    expect(shape(relisted.sql)).toContain(
      'where ("series_merges"."user_id" = ? and not "series_merges"."target_created" and "series_merges"."target_series_id" in (?::uuid))',
    )
    expect(relisted.params).toEqual([PUSH, USER, TARGET])
    expect(guard!.sql).toContain(`'series_merge_undo_stale'`)
    expect(guard!.params).toEqual(expect.arrayContaining([MERGE, USER, TARGET]))
    expect(toPull!.params).toEqual([PULL, USER, TARGET, MOVED])
    expect(toPush!.params).toEqual([PUSH, USER, TARGET, KEPT])
    expect(orphans!.params).toEqual([PUSH, USER, TARGET])
    expect(shape(removed!.sql)).toContain(
      `"events"."series_id" = ?) and "events"."status" = ? and "events"."start_at" > ? and ${NO_CHECK_IN})`,
    )
    expect(restorePush!.params).toEqual(
      expect.arrayContaining([LATER.toISOString(), PUSH, USER, TARGET]),
    )
    expect(restorePull!.params).toEqual(
      expect.arrayContaining([LATER.toISOString(), PULL, USER, TARGET]),
    )
  })

  it('takes back what is still listed of a series kept aside, then drops the list', async () => {
    const LIST = 'aaaaaaaa-0000-4000-8000-000000000008'
    const restored = [push({ until: LATER }), pull({ until: LATER, ...MONTHLY })]
    stored({
      target: targetOf(restored),
      sources: restored.map((row) => ({ ...row, until: NOW, mergedIntoId: TARGET })),
      merge: { sources: [sources[0], { ...sources[1], sharingBefore: [], listedBy: LIST }] },
    })

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    const statements = batched()
    const listed =
      '(("events"."user_id" = ? and "events"."id" in (select "event_id" from "series_merge_events" where ("series_merge_events"."merge_id" = ? and "series_merge_events"."kind" = ?))) and "events"."series_id" is null)'
    expect(shape(statements[2]!.sql)).toContain(`("events"."series_id" = ? or ${listed})`)
    const at = statements.findIndex((call) =>
      call.sql.startsWith(
        'update "events" set "series_id" = "series_merge_events"."from_series_id"',
      ),
    )
    const [back, days, dropped] = statements.slice(at)
    expect(back!.params).toEqual([USER, LIST, 'reparented', MERGE])
    expect(shape(days!.sql)).toContain('"check_ins"."series_id" is null')
    expect(days!.params).toEqual([USER, USER, LIST, 'reparented'])
    expect(dropped!.sql).toMatch(/^delete from "series_merges"/)
    expect(dropped!.params).toEqual([LIST, USER, false])
    // Gone before the merged series' own adds are listed under a source.
    const relisted = statements.findIndex((call) =>
      call.sql.startsWith('update "series_merges" set "target_series_id"'),
    )
    expect(relisted).toBeGreaterThan(at + 2)
  })

  it('gives an event moved back the number its time has on its own series', async () => {
    const both = { weekdays: [MONDAY, TUESDAY], startMinutes: START + 60 }
    stored({
      target: targetOf([push({ until: LATER }), pull({ until: LATER, ...both })]),
      sources: [
        push({ until: NOW, mergedIntoId: TARGET }),
        pull({ until: NOW, mergedIntoId: TARGET, ...both }),
      ],
    })

    await undoSeriesMergeFor(USER, { mergeId: MERGE })

    const [, , , , toPull, toPush] = batched()
    expect(shape(toPull!.sql)).toContain(
      'set "series_id" = ?, "series_slot" = case when "events"."series_slot" = ? then ?::smallint ' +
        'else "events"."series_slot" end',
    )
    expect(toPull!.params).toEqual([PULL, 1, 0, USER, TARGET, MOVED])
    // Push has no extra time on the merged series.
    expect(toPush!.params).toEqual([PUSH, USER, TARGET, KEPT])
  })

  it('gives the events their recorded sharing back, and keeps on the sources what was set since', async () => {
    stored({ merge: { sources: sources.map((source) => ({ ...source, sharingBefore: [] })) } })

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    const statements = batched()
    const place = (needle: string): number =>
      statements.findIndex((call) => call.sql.includes(needle))
    const back = place(`-> 'sharingBefore'`)
    const kept = place('update "event_series" set "visibility"')
    const passedOn = place('update "series_merges" set "sources"')
    // The sharing goes back while the events are still on the merged series.
    expect(back).toBe(place('with "claimed"') + 1)
    expect(place('update "events" set "series_id"')).toBe(back + 1)
    expect(kept).toBe(place('update "event_series" set "until"') + sources.length)
    const held = kept + 1
    expect(shape(statements[held]!.sql)).toMatch(/^update "events" set "visibility" = /)
    expect(passedOn).toBe(held + 1)
    expect(statements[back]!.params).toEqual([MERGE, USER, USER, TARGET])
    expect(statements[back]!.sql).not.toContain('"updated_at" =')
    expect(statements[kept]!.params).toEqual([
      'private',
      false,
      false,
      USER,
      PUSH,
      PULL,
      MERGE,
      USER,
    ])
    expect(statements[passedOn]!.params).toEqual([USER, true, PUSH, PULL, MERGE, USER])
    expect(statements[held]!.params).toEqual([
      'private',
      false,
      false,
      USER,
      MERGE,
      'reparented',
      MERGE,
      USER,
    ])
    for (const index of [kept, held, passedOn]) {
      expect(statements[index]!.sql).toContain(`@> '[{"sharingSet": true}]'::jsonb`)
    }
  })

  it('holds the kept events the merged series made to the source each goes back to', async () => {
    stored({ merge: { sources: sources.map((source) => ({ ...source, sharingBefore: [] })) } })

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    const statements = batched()
    const made = statements.findIndex((call) =>
      /^update "events" set "visibility" .* from "event_series"/.test(call.sql),
    )
    const passedOn = statements.findIndex((call) =>
      call.sql.includes('update "series_merges" set "sources"'),
    )
    // After the sources have their own sharing back; never the moved event, which has its own.
    expect(made).toBe(passedOn + 1)
    expect(statements[made]!.sql).not.toContain('"updated_at" =')
    expect(shape(statements[made]!.sql)).toContain(
      'where ("events"."user_id" = ? and "events"."id" in (?) and "event_series"."id" = "events"."series_id" and "event_series"."user_id" = ?)',
    )
    expect(statements[made]!.params).toEqual([USER, KEPT, USER])
  })

  it('holds none of them for a merge recorded without its events’ sharing', async () => {
    stored()

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    expect(batched().some((call) => call.sql.includes('update "events" set "visibility"'))).toBe(
      false,
    )
  })

  it('answers Not found for a merge that is not the caller’s or was undone', async () => {
    stored({ merge: null })

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toEqual({ error: NOT_FOUND })
    expect(shape(proxy.calls[0]!.sql)).toContain(
      'where ("series_merges"."id" = ? and "series_merges"."user_id" = ? and "series_merges"."target_created" = ? and "series_merges"."undone_at" is null)',
    )
    expect(await undoSeriesMergeFor(USER, { mergeId: 'not-an-id' })).toHaveProperty('error')
  })

  it.each([
    ['the merged series is gone', { target: null }],
    ['the merge did not create it', { merge: { targetCreated: false } }],
    ['it was merged on', { target: { ...targetOf([push(), pull()]), mergedIntoId: PUSH } }],
    ['a source is gone', { sources: [push({ mergedIntoId: TARGET })] }],
    [
      'a source was taken out',
      { sources: [push({ mergedIntoId: TARGET }), pull({ mergedIntoId: null })] },
    ],
    [
      'it was edited',
      {
        merge: { sources: sources.map((source) => ({ ...source, untilBefore: null })) },
        target: targetOf([push(), pull()], { startMinutes: START + 60 }),
      },
    ],
  ])('is closed once %s', async (_why, state) => {
    stored(state as Stored)

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toEqual({
      error: SERIES_MERGE_UNDO_CLOSED,
    })
    expect(batched()).toEqual([])
  })

  it.each([
    ['at the merge’s mark', MARK.toISOString(), true],
    ['just past it', new Date(MARK.getTime() + 1).toISOString(), false],
    ['at no time', null, false],
  ])('answers a session it has no record of, %s (%s), closed: %s', async (_when, start, closed) => {
    stored()
    madeRows(madeAt(start, false))

    const result = await undoSeriesMergeFor(USER, { mergeId: MERGE })

    if (closed) {
      expect(result).toEqual({ error: SERIES_MERGE_UNDO_REBUILT })
      expect(batched()).toEqual([])
    } else {
      expect(result).toHaveProperty('data')
    }
  })

  it('refuses unless the merged series’ events are as read, by their fingerprint', async () => {
    stored()

    await undoSeriesMergeFor(USER, { mergeId: MERGE })

    const fingerprint =
      '(select md5(string_agg(concat_ws(?, "fingerprinted"."id", "fingerprinted"."status", "fingerprinted"."series_slot", ' +
      'coalesce((extract(epoch from "fingerprinted"."start_at") * 1000)::bigint::text, ?), ' +
      'extract(epoch from "fingerprinted"."updated_at"), "fingerprinted"."visibility", ' +
      '"fingerprinted"."location_visible", "fingerprinted"."description_visible", ' +
      'exists (select "id" from "check_ins" where "check_ins"."event_id" = "fingerprinted"."id")), ' +
      '? order by "fingerprinted"."id")) from "events" "fingerprinted" ' +
      'where ("fingerprinted"."user_id" = ? and "fingerprinted"."series_id" = ?))'
    const read = proxy.calls.find((call) => call.sql.includes('left join "series_merge_events"'))
    expect(shape(read!.sql)).toContain(fingerprint)
    const guard = batched().find((call) => call.sql.startsWith('with "claimed"'))
    expect(shape(guard!.sql)).toContain(`${fingerprint} is not distinct from ?`)
    expect(guard!.params).toEqual(expect.arrayContaining([USER, TARGET, FINGERPRINT]))
  })

  /** The merged series, generated through `THROUGH`. */
  const standing = targetOf([push({ until: LATER }), pull({ until: LATER })], {
    generatedThrough: THROUGH,
  })

  /** The late Tuesday's row as `PULL`'s plan has it, a week past the kept days. */
  const lateRow = (startAt: string): Row => ({
    userId: USER,
    seriesId: PULL,
    seriesSlot: 0,
    title: 'Gym - pull',
    description: null,
    visibility: 'public',
    locationVisible: true,
    descriptionVisible: true,
    details: [],
    startAt: new Date(startAt),
    endAt: new Date(startAt),
  })

  /** The merged series' own session of `startAt`, private, edited or not. */
  function madeAt(startAt: string | null, edited: boolean): unknown[] {
    const sharing = ['Gym - pull', null, 'private', true, true, []]
    return [
      MADE,
      startAt,
      null,
      'pending',
      false,
      0,
      null,
      null,
      ...sharing,
      edited,
      ...UNEDITED,
      FINGERPRINT,
    ]
  }

  function madeRows(...rows: unknown[][]): void {
    const respond = proxy.respond
    proxy.respond = (call) =>
      call.sql.includes('left join "series_merge_events"') ? rows : respond(call)
  }

  const written = (): Call | undefined =>
    batched().find((call) => call.sql.startsWith('insert into "events"'))

  it('makes a series’ late sessions itself when one was edited stricter, from its own mark', async () => {
    stored({ target: standing })
    madeRows(madeAt(NEXT_TUESDAY, true), madeAt(LATE_TUESDAY, false))
    vi.mocked(planSeriesGeneration).mockImplementation(async (series) => ({
      rows:
        series.id === PULL ? ([PAST_MONDAY, NEXT_TUESDAY, LATE_TUESDAY].map(lateRow) as never) : [],
      generatedThrough: MARK,
    }))

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    expect(planSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ id: PULL, mergedIntoId: null }),
      NOW,
      { from: MARK, to: new Date(THROUGH.getTime() + 1) },
      { sharingChoices: [] },
    )
    const { sql, params } = written()!
    expect(sql).toContain('"events"')
    expect(params.filter((value) => value === 'private' || value === 'public')).toEqual([
      'private',
      'public',
    ])
    expect(params).not.toContain(PAST_MONDAY)
    const restores = batched().filter((call) => call.sql.startsWith('update "event_series" set'))
    expect(restores.map((call) => call.sql.includes('"generated_through"'))).toEqual([false, true])
    const statements = batched().map((call) => call.sql)
    expect(statements.indexOf(sql)).toBeGreaterThan(statements.indexOf(restores[1]!.sql))
  })

  it('makes them at the source’s own number, held to the sessions of its time alone', async () => {
    const days = { weekdays: [MONDAY, TUESDAY] }
    const twice = { ...days, startMinutes: START + 60 }
    stored({
      target: targetOf([push({ until: LATER, ...days }), pull({ until: LATER, ...twice })], {
        generatedThrough: THROUGH,
      }),
      sources: [
        push({ until: NOW, mergedIntoId: TARGET, ...days }),
        pull({ until: NOW, mergedIntoId: TARGET, ...twice }),
      ],
    })
    // Pull's own time is the extra time 1 of the merged series.
    const SLOT_COLUMN = 5
    const atExtraTime = (row: unknown[]): unknown[] =>
      row.map((value, index) => (index === SLOT_COLUMN ? 1 : value))
    madeRows(
      atExtraTime(madeAt(NEXT_TUESDAY, true)),
      atExtraTime(madeAt(LATE_TUESDAY, false)),
      // Push's, edited private on the day whose Pull was left alone.
      madeAt(LATE_TUESDAY, true),
    )
    vi.mocked(planSeriesGeneration).mockImplementation(async (series) => ({
      rows: series.id === PULL ? ([NEXT_TUESDAY, LATE_TUESDAY].map(lateRow) as never) : [],
      generatedThrough: MARK,
    }))

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    const { params } = written()!
    expect(params.filter((value) => value === 'private' || value === 'public')).toEqual([
      'private',
      'public',
    ])
    expect(params.filter((value) => typeof value === 'number')).toEqual([0, 0])
  })

  it.each([
    ['its own mark', MARK.toISOString(), MARK],
    ['the merge, its mark being older', '2026-02-01T00:00:00.000Z', MERGED_AT],
    ['the merge, without a mark', null, MERGED_AT],
  ])('plans a source’s late sessions from %s', async (_name, generatedThrough, from) => {
    stored({
      target: standing,
      sources: [
        push({ until: NOW, mergedIntoId: TARGET }),
        pull({ until: NOW, mergedIntoId: TARGET, generatedThrough }),
      ],
    })
    madeRows(madeAt(NEXT_TUESDAY, true))

    await undoSeriesMergeFor(USER, { mergeId: MERGE })

    expect(planSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ id: PULL }),
      NOW,
      {
        from,
        to: new Date(THROUGH.getTime() + 1),
      },
      { sharingChoices: [] },
    )
  })

  it.each([
    ['nothing was edited', madeAt(NEXT_TUESDAY, false), {}],
    ['the merged series never generated', madeAt(NEXT_TUESDAY, true), { generatedThrough: null }],
  ])('leaves every series to its own generation when %s', async (_name, row, target) => {
    stored({
      target: { ...standing, ...target },
    })
    madeRows(row)

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    expect(planSeriesGeneration).not.toHaveBeenCalled()
    expect(written()).toBeUndefined()
  })

  it('asks for the days skipped in Google of a source that followed it before the merge', async () => {
    const link = (state: 'active' | 'detached', kind = 'series'): Row => ({ kind, state })
    stored({
      target: standing,
      merge: {
        sources: [
          { ...sources[0], links: [link('detached'), link('active', 'instance')] },
          { ...sources[1], links: [link('active')] },
        ],
      },
    })
    madeRows(madeAt(NEXT_TUESDAY, true))

    await undoSeriesMergeFor(USER, { mergeId: MERGE })

    expect(vi.mocked(storedOptionsOf).mock.calls.map((call) => call[3])).toEqual([new Set([PULL])])
  })

  it('takes one made again as edited while it shares less than its weekday does', async () => {
    const block = (shared: boolean): Row => ({ id: KEPT, kind: 'note', text: 'Mat', shared })
    const details = [block(true)]
    stored({
      target: targetOf([push({ until: LATER }), pull({ until: LATER, details })], {
        generatedThrough: THROUGH,
      }),
      sources: [
        push({ until: NOW, mergedIntoId: TARGET }),
        pull({ until: NOW, mergedIntoId: TARGET, details }),
      ],
    })
    const again = madeAt(NEXT_TUESDAY, false)
    madeRows(again.with(BLOCKS_AT, [block(false)]))
    vi.mocked(planSeriesGeneration).mockImplementation(async (series) => ({
      rows: series.id === PULL ? ([{ ...lateRow(NEXT_TUESDAY), details }] as never) : [],
      generatedThrough: MARK,
    }))

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    expect(written()!.params).toContain(JSON.stringify([block(false)]))
  })

  it('adds none where a session going back already starts, nor on a series never generated', async () => {
    stored({
      target: standing,
      sources: [
        push({ until: NOW, mergedIntoId: TARGET, generatedThrough: null }),
        pull({ until: NOW, mergedIntoId: TARGET }),
      ],
    })
    const [, ...rest] = madeAt(LATE_TUESDAY, true)
    madeRows(madeAt(null, true), [MOVED, ...rest.slice(0, 5), 'reparented', PULL, ...rest.slice(7)])
    vi.mocked(planSeriesGeneration).mockImplementation(async (series) => ({
      rows: series.id === PULL ? ([NEXT_TUESDAY, LATE_TUESDAY].map(lateRow) as never) : [],
      generatedThrough: MARK,
    }))

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    expect(written()!.params.filter((value) => value === 'private')).toHaveLength(1)
  })

  /** The columns Undo reads a moved session's old start, status, sharing and `fixed` in. */
  const [FROM_AT, STATUS_AT, PLACE_AT, FIXED_AT] = [2, 3, 11, 16]
  /** A session the merge moved, which a person moved from `NEXT_TUESDAY` to `LATE_TUESDAY`. */
  const carried = (): unknown[] => {
    const [, ...rest] = madeAt(LATE_TUESDAY, true)
    return [MOVED, ...rest.slice(0, 5), 'reparented', PULL, ...rest.slice(7)].with(
      FROM_AT,
      NEXT_TUESDAY,
    )
  }
  const THIRD_TUESDAY = '2026-05-12T09:00:00.000Z'

  function lateTuesdays(): void {
    vi.mocked(planSeriesGeneration).mockImplementation(async (series) => ({
      rows:
        series.id === PULL
          ? ([NEXT_TUESDAY, LATE_TUESDAY, THIRD_TUESDAY].map(lateRow) as never)
          : [],
      generatedThrough: MARK,
    }))
  }

  it.each([
    ['still to come', carried(), [LATE_TUESDAY, THIRD_TUESDAY]],
    ['done', carried().with(STATUS_AT, 'completed'), [LATE_TUESDAY, THIRD_TUESDAY]],
    [
      'Fixed and done',
      carried().with(STATUS_AT, 'completed').with(FIXED_AT, true),
      [LATE_TUESDAY, THIRD_TUESDAY],
    ],
    // As the nightly fill has it: a Fixed one still to come holds where it stands too.
    ['Fixed and still to come', carried().with(FIXED_AT, true), [THIRD_TUESDAY]],
  ])(
    'counts a moved session going back for the day it came from: %s',
    async (_state, row, made) => {
      stored({ target: standing })
      madeRows(madeAt(null, true), row)
      lateTuesdays()

      expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

      const starts = [LATE_TUESDAY, NEXT_TUESDAY, THIRD_TUESDAY].filter((start) =>
        written()!.params.includes(start),
      )
      expect(starts).toEqual(made)
    },
  )

  it('makes one beside a moved session as that one stands, and as the merge recorded it', async () => {
    const recorded = {
      eventId: MOVED,
      visibility: 'public',
      locationVisible: true,
      descriptionVisible: false,
      updatedAt: STAMP,
    }
    stored({
      target: standing,
      merge: {
        sources: sources.map((source) => ({
          ...source,
          ...(source.seriesId === PULL && { sharingBefore: [recorded] }),
        })),
      },
    })
    madeRows(madeAt(null, true), carried().with(PLACE_AT, false))
    lateTuesdays()

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    // Place, description and the mark of the one beside it, then those of the next.
    const shown = written()!.params.filter((value) => typeof value === 'boolean')
    expect(shown).toEqual([false, false, true, true, true])
  })

  it('compares with no events when the merged series had none as read', async () => {
    stored()
    const respond = proxy.respond
    proxy.respond = (call) =>
      call.sql.includes('left join "series_merge_events"') ? [] : respond(call)

    await undoSeriesMergeFor(USER, { mergeId: MERGE })

    const guard = batched().find((call) => call.sql.startsWith('with "claimed"'))
    expect(guard!.params.at(-1)).toBeNull()
  })

  it('answers a refused guard as a change while undoing, and throws any other failure', async () => {
    stored()
    const respond = proxy.respond
    proxy.respond = (call) => {
      if (call.sql.startsWith('with "claimed"')) throw guardRefusal('series_merge_undo_stale')
      return respond(call)
    }

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toEqual({
      error: SERIES_MERGE_UNDO_MOVED,
    })

    proxy.respond = (call) => {
      if (call.sql.startsWith('with "claimed"')) throw new Error('connection lost')
      return respond(call)
    }
    await expect(undoSeriesMergeFor(USER, { mergeId: MERGE })).rejects.toThrow()
  })

  // The expiry sweep deletes several events in one statement, locked in no set
  // order, so Postgres may abort Undo to free the two.
  const driverError = (code: string): Error =>
    Object.assign(new Error('the batch failed'), { code })

  it.each([
    ['as the driver throws it', driverError('40P01')],
    ['wrapped as a cause', new DrizzleQueryError('batch', [], driverError('40P01'))],
  ])('answers a deadlock %s as a change while undoing', async (_how, failure) => {
    stored()
    proxy.batchError = failure

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toEqual({
      error: SERIES_MERGE_UNDO_MOVED,
    })
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('throws a batch failure with another SQLSTATE', async () => {
    stored()
    const failure = driverError('23503')
    proxy.batchError = failure

    await expect(undoSeriesMergeFor(USER, { mergeId: MERGE })).rejects.toBe(failure)
  })
})

describe('undoableMergesFor', () => {
  const OTHER = 'aaaaaaaa-0000-4000-8000-000000000008'
  const merged = [
    push({ until: NOW, mergedIntoId: TARGET }),
    pull({ until: NOW, mergedIntoId: TARGET }),
  ]

  /** The earliest session with no record of its merge, as the grouped read answers it. */
  let earliest: string | null = null

  beforeEach(() => {
    earliest = null
  })

  function stored(target: Row | null, merge: Row = {}, rows: readonly Row[] = merged): void {
    proxy.respond = ({ sql }) => {
      if (sql.includes('min("events"."start_at")')) {
        return earliest === null ? [] : [[MERGE, earliest]]
      }
      if (sql.includes('from "series_merges"')) {
        return answer(getTableColumns(seriesMerges), [
          {
            id: MERGE,
            userId: USER,
            targetSeriesId: TARGET,
            targetCreated: true,
            sources,
            mergedAt: STAMP,
            ...merge,
          },
        ])
      }
      if (sql.includes('from "event_series"')) {
        return seriesRows(target === null ? rows : [target, ...rows])
      }
      return []
    }
  }

  it('reads nothing for no series', async () => {
    expect(await undoableMergesFor(USER, [])).toEqual(new Map())
    expect(proxy.calls).toEqual([])
  })

  it('reads nothing more when none of the series has an open merge', async () => {
    expect(await undoableMergesFor(USER, [TARGET])).toEqual(new Map())
    expect(proxy.calls).toHaveLength(1)
  })

  it('names the open merge of each merged series that Undo would restore, reading only the caller’s rows', async () => {
    stored(targetOf([push({ until: LATER }), pull({ until: LATER })]))

    expect(await undoableMergesFor(USER, [TARGET, OTHER])).toEqual(new Map([[TARGET, MERGE]]))

    const [merges, series, unrecorded] = proxy.calls
    expect(shape(merges!.sql)).toContain(
      'where ("series_merges"."user_id" = ? and "series_merges"."target_created" = ? and "series_merges"."undone_at" is null and "series_merges"."target_series_id" in (?, ?))',
    )
    expect(merges!.params).toEqual([USER, true, TARGET, OTHER])
    expect(shape(series!.sql)).toContain(
      'where ("event_series"."user_id" = ? and "event_series"."id" in (?, ?, ?))',
    )
    expect(series!.params).toEqual([USER, TARGET, PUSH, PULL])
    expect(shape(unrecorded!.sql)).toBe(
      'select "series_merges"."id", min("events"."start_at") from "series_merges" ' +
        'inner join "events" on ("events"."user_id" = ? and "events"."series_id" = "series_merges"."target_series_id") ' +
        'left join "series_merge_events" on ("series_merge_events"."merge_id" = "series_merges"."id" and "series_merge_events"."event_id" = "events"."id") ' +
        'where ("series_merges"."user_id" = ? and "series_merges"."id" in (?) and "series_merge_events"."event_id" is null) ' +
        'group by "series_merges"."id"',
    )
    expect(unrecorded!.params).toEqual([USER, USER, MERGE])
    expect(proxy.calls).toHaveLength(3)
  })

  it('leaves out one whose sessions were made again, and keeps one that only made later ones', async () => {
    stored(targetOf([push({ until: LATER }), pull({ until: LATER })]))

    earliest = MARK.toISOString()
    expect(await undoableMergesFor(USER, [TARGET])).toEqual(new Map())

    earliest = new Date(MARK.getTime() + 1).toISOString()
    expect(await undoableMergesFor(USER, [TARGET])).toEqual(new Map([[TARGET, MERGE]]))
  })

  it('leaves out a merged series whose Undo is closed: edited since, or not made by its merge', async () => {
    stored(targetOf([push({ until: LATER }), pull({ until: LATER })], { startMinutes: START + 60 }))
    expect(await undoableMergesFor(USER, [TARGET])).toEqual(new Map())
    expect(proxy.calls).toHaveLength(2)

    stored(targetOf([push({ until: LATER }), pull({ until: LATER })]), { targetCreated: false })
    expect(await undoableMergesFor(USER, [TARGET])).toEqual(new Map())
  })

  it('names a series whose Undo a change closed: edited since, or its sessions made again', async () => {
    const edited = new Set<string>()
    stored(targetOf([push({ until: LATER }), pull({ until: LATER })], { startMinutes: START + 60 }))
    await undoableMergesFor(USER, [TARGET], edited)
    expect(edited).toEqual(new Set([TARGET]))

    const remade = new Set<string>()
    stored(targetOf([push({ until: LATER }), pull({ until: LATER })]))
    earliest = MARK.toISOString()
    await undoableMergesFor(USER, [TARGET], remade)
    expect(remade).toEqual(new Set([TARGET]))
  })

  it('names none that can still be undone, is gone, was merged on or lost a source', async () => {
    const changed = new Set<string>()
    stored(targetOf([push({ until: LATER }), pull({ until: LATER })]))
    await undoableMergesFor(USER, [TARGET], changed)
    stored(null)
    await undoableMergesFor(USER, [TARGET], changed)
    stored(targetOf([push({ until: LATER }), pull({ until: LATER })]), {}, [merged[0]!])
    await undoableMergesFor(USER, [TARGET], changed)
    stored(targetOf([push({ until: LATER }), pull({ until: LATER })], { mergedIntoId: OTHER }))
    await undoableMergesFor(USER, [TARGET], changed)
    expect(changed).toEqual(new Set())
  })

  it('leaves out a merged series that is gone, or one with a source gone', async () => {
    stored(null)
    expect(await undoableMergesFor(USER, [TARGET])).toEqual(new Map())

    stored(targetOf([push({ until: LATER }), pull({ until: LATER })]), {}, [merged[0]!])
    expect(await undoableMergesFor(USER, [TARGET])).toEqual(new Map())
  })
})
