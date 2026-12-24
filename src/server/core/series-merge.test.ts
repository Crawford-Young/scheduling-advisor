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
vi.mock('@/server/generation', () => ({ planSeriesGeneration: vi.fn() }))
vi.mock('@/server/google-import/links', () => ({ googleLinkedSeries: vi.fn() }))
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

import { getTableColumns } from 'drizzle-orm'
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
  undoableMergesFor,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { planSeriesGeneration } from '@/server/generation'
import { googleLinkedSeries } from '@/server/google-import/links'

const USER = 'user-a'
const PUSH = 'aaaaaaaa-0000-4000-8000-000000000001'
const PULL = 'aaaaaaaa-0000-4000-8000-000000000002'
const TARGET = 'aaaaaaaa-0000-4000-8000-000000000003'
const MERGE = 'aaaaaaaa-0000-4000-8000-000000000004'
const MOVED = 'aaaaaaaa-0000-4000-8000-000000000005'
const MADE = 'aaaaaaaa-0000-4000-8000-000000000006'
const KEPT = 'aaaaaaaa-0000-4000-8000-000000000007'
const NOW = new Date('2026-03-02T12:00:00.000Z')
const MARK = new Date('2026-04-27T12:00:00.000Z')
const LATER = new Date('2026-09-01T00:00:00.000Z')
const STAMP = '2026-03-01 00:00:00'
const MONDAY = 1
const TUESDAY = 2
const START = 540
/** A past Monday, 09:00 UTC. */
const PAST_MONDAY = '2026-02-23T09:00:00.000Z'
const NEXT_TUESDAY = '2026-03-03T09:00:00.000Z'
const NEXT_WEDNESDAY = '2026-03-04T09:00:00.000Z'
const NO_CHECK_IN =
  'not exists (select "id" from "check_ins" where "check_ins"."event_id" = "events"."id")'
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
    mergedIntoId: null,
    ...overrides,
  }
}

const push = (overrides: Row = {}): Row => sourceRow(overrides)
const pull = (overrides: Row = {}): Row =>
  sourceRow({ id: PULL, title: 'Gym - pull', weekdays: [TUESDAY], ...overrides })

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
  vi.mocked(googleLinkedSeries).mockResolvedValue(new Set())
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
    expect(googleLinkedSeries).toHaveBeenCalledWith(USER, [PUSH, PULL])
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
  function mergeable(): void {
    proxy.respond = ({ sql }) => {
      if (sql.startsWith('select') && sql.includes('from "event_series"')) {
        return seriesRows([push(), pull()])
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
      'insert into "event_series" (',
      'with "ended" as (update "eve',
      'insert into "series_merges" ',
      'insert into "series_merge_ev',
      'select "id" from "events" wh',
      'update "series_merges" set "',
      'update "events" set "series_',
      'insert into "goal_series_lin',
    ])
    for (const call of statements) expect(call.params).toContain(USER)
    const [insert, guard, record, reparent, lock, keep, move, links] = statements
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
                visibility: 'public',
              },
            ]
          : [],
      generatedThrough: MARK,
    }))

    const result = await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' })

    const { seriesId, mergeId } = (result as { data: { seriesId: string; mergeId: string } }).data
    expect(planSeriesGeneration).toHaveBeenCalledWith(expect.objectContaining({ id: PULL }), NOW, {
      from: NOW,
      to: new Date(MARK.getTime() + 1),
    })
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

  it('answers the refusals in words and writes nothing', async () => {
    mergeable()
    vi.mocked(googleLinkedSeries).mockResolvedValue(new Set([PULL]))

    expect(await mergeSeriesFor(USER, { seriesIds: [PUSH, PULL], title: 'Gym' })).toEqual({
      error: '“Gym - pull” comes from Google Calendar.',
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
  return {
    ...target,
    id: TARGET,
    userId: USER,
    generatedThrough: MARK.toISOString(),
    createdAt: STAMP,
    updatedAt: STAMP,
    ...overrides,
  }
}

describe('undoSeriesMergeFor', () => {
  interface Stored {
    readonly merge?: Row | null
    readonly target?: Row | null
    readonly sources?: readonly Row[]
  }

  /** What `PULL` generates: one row on the day of `MADE`. */
  const planned = {
    userId: USER,
    seriesId: PULL,
    title: 'Gym - pull',
    startAt: new Date(NEXT_TUESDAY),
    visibility: 'private' as const,
    locationVisible: false,
    descriptionVisible: false,
    details: [],
  }

  /** One of the merged series' events as Undo reads it, its sharing the strictest. */
  const state = (
    id: string,
    startAt: string,
    record: readonly [string, string] | null,
    [status, checkedIn]: readonly [string, boolean] = ['pending', false],
  ): unknown[] => {
    const [kind, from] = record ?? [null, null]
    return [id, startAt, status, checkedIn, 'private', false, false, [], kind, from, FINGERPRINT]
  }

  function stored({ merge, target, sources: rows }: Stored = {}): void {
    vi.mocked(planSeriesGeneration).mockImplementation(async (series) => ({
      rows: series.id === PULL ? [planned] : [],
      generatedThrough: MARK,
    }))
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
          state(MOVED, NEXT_WEDNESDAY, ['reparented', PULL]),
          state(MADE, NEXT_TUESDAY, null),
          state(KEPT, PAST_MONDAY, null, ['completed', true]),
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
      'select "id" from "event_series" where ("',
      'select "id" from "events" where ("events',
      'with "claimed" as (update "series_merges',
      'select 1 / (count(*) filter (where "chan',
      'update "events" set "series_id" = ? wher',
      'update "events" set "series_id" = ? wher',
      'update "check_ins" set "series_id" = "ev',
      'update "check_ins" set "series_id" = ? w',
      'delete from "events" where (("events"."u',
      'update "event_series" set "until" = ?, "',
      'update "event_series" set "until" = ?, "',
      'select 1 / (count(*) = ?)::int from "eve',
      'insert into "events" ("id", "user_id", "',
      'delete from "goal_series_links" where ("',
      'insert into "goal_series_links" ("goal_i',
      'delete from "event_series" where ("event',
    ])
    for (const call of statements) expect(call.params).toContain(USER)
    const [
      seriesLock,
      lock,
      guard,
      ,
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
      'select "id" from "events" where ("events"."user_id" = ? and "events"."series_id" = ?) for update',
    )
    expect(lock!.params).toEqual([USER, TARGET])
    // The goal links follow what the merged series holds now: one it lost
    // leaves every source, one it gained goes to each in ONE statement (a
    // later statement of the batch would see the first source's new link),
    // all the caller's own.
    const [lost, gained] = statements.slice(-3, -1)
    expect(shape(lost!.sql)).toContain('not exists')
    expect(lost!.params).toEqual([USER, PUSH, PULL, USER, TARGET])
    expect(shape(gained!.sql)).toContain('not exists')
    expect(shape(gained!.sql)).toMatch(/on conflict do nothing$/)
    expect(gained!.params).toEqual([USER, PUSH, PULL, USER, TARGET, USER, PUSH, PULL])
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
    expect(back).toBe(place('select 1 / (count(*) filter') + 1)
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
    expect(statements[passedOn]!.params).toEqual([USER, PUSH, PULL, MERGE, USER])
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
    // The plans' check, the new rows, then this, after the sources' sharing; never the moved event, which has its own.
    expect(made).toBe(passedOn + 3)
    expect(statements[made]!.sql).not.toContain('"updated_at" =')
    expect(shape(statements[made]!.sql)).toContain(
      'where ("events"."user_id" = ? and "events"."id" in (?, ?) and "event_series"."id" = "events"."series_id" and "event_series"."user_id" = ?)',
    )
    expect(shape(statements[made - 1]!.sql)).toMatch(/^insert into "events"/)
    const again = statements[made - 1]!.params[0]
    expect(statements[made]!.params).toEqual([USER, KEPT, again, USER])
  })

  it('makes a source’s own sessions again up to its mark, for the ones it removes', async () => {
    stored()

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    // Planned from now to the mark as if it had made none.
    expect(planSeriesGeneration).toHaveBeenCalledWith(
      expect.objectContaining({ id: PULL, until: LATER, generatedThrough: null }),
      NOW,
      { from: NOW, to: new Date(MARK.getTime() + 1) },
    )
    const written = batched().filter((call) => call.sql.startsWith('insert into "events"'))
    expect(written).toHaveLength(1)
    expect(written[0]!.params).toEqual(expect.arrayContaining([PULL, NEXT_TUESDAY]))
  })

  it.each([
    ['a mark before them', { generatedThrough: NOW.toISOString() }],
    ['no mark', { generatedThrough: null }],
  ])('leaves them to generation for a source with %s', async (_why, mark) => {
    stored({
      sources: [
        push({ until: NOW, mergedIntoId: TARGET, ...mark }),
        pull({ until: NOW, mergedIntoId: TARGET, ...mark }),
      ],
      target: targetOf([push({ until: LATER, ...mark }), pull({ until: LATER, ...mark })]),
    })

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    expect(batched().some((call) => call.sql.startsWith('insert into "events"'))).toBe(false)
  })

  describe('the sharing of a session made again', () => {
    const FRIENDS = { visibility: 'friends', locationVisible: true, descriptionVisible: true }
    const GONE = 'aaaaaaaa-0000-4000-8000-00000000000b'
    /** The merged series is private, `PULL` open to friends; `replaced` is the row that goes. */
    async function madeSharing(
      replaced: readonly [string, boolean, boolean],
      moved?: Row,
      isRecorded = true,
    ): Promise<unknown[]> {
      const of = (until: Date, mergedIntoId: string | null): Row[] => [
        push({ until, mergedIntoId }),
        pull({ until, mergedIntoId, ...FRIENDS }),
      ]
      const sharingBefore = moved === undefined ? [] : [{ updatedAt: STAMP, ...FRIENDS, ...moved }]
      stored({
        merge: {
          sources: isRecorded ? sources.map((source) => ({ ...source, sharingBefore })) : sources,
        },
        sources: of(NOW, TARGET),
        target: targetOf(of(LATER, null)),
      })
      vi.mocked(planSeriesGeneration).mockImplementation(async (series) => ({
        rows:
          series.id === PULL ? [{ ...planned, ...FRIENDS, visibility: 'friends' as const }] : [],
        generatedThrough: MARK,
      }))
      const respond = proxy.respond
      proxy.respond = (call) =>
        call.sql.includes('left join "series_merge_events"')
          ? [[MADE, NEXT_TUESDAY, 'pending', false, ...replaced, [], null, null, FINGERPRINT]]
          : respond(call)

      expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

      const { sql, params } = batched().find((call) => call.sql.startsWith('insert into "events"'))!
      const [names, values] = sql
        .split(' values ')
        .map((list) => list.match(/"\w+"|default|\$\d+/g)!)
      const sent = [...params]
      const columns = names!.slice(-values!.length)
      const row = new Map(
        columns.map((column, at) => [column, values![at] === 'default' ? null : sent.shift()]),
      )
      return ['"visibility"', '"location_visible"', '"description_visible"'].map((one) =>
        row.get(one),
      )
    }

    it.each([
      ['its series’ where the replaced one had the merged series’', undefined],
      ['its series’ beside a moved one that was no stricter', { eventId: GONE }],
      [
        'its series’ beside a stricter one that is still there',
        { eventId: MADE, visibility: 'busy' },
      ],
    ])('is %s', async (_which, moved) => {
      expect(await madeSharing(['private', false, false], moved)).toEqual(['friends', true, true])
    })

    it.each([
      ['its visibility', ['busy', false, false]],
      ['its place', ['private', true, false]],
      ['its description', ['private', false, true]],
    ] as const)('is no looser than the replaced one with %s set by hand', async (_which, own) => {
      expect(await madeSharing(own)).toEqual([...own])
    })

    it.each([
      ['busy', { visibility: 'busy' }],
      ['without its place', { locationVisible: false }],
      ['without its description', { descriptionVisible: false }],
    ])('is the merged series’ where a moved one that is gone was %s', async (_which, own) => {
      const made = await madeSharing(['private', false, false], { eventId: GONE, ...own })

      expect(made).toEqual(['private', false, false])
    })

    it('is the merged series’ on a merge made before moved sessions’ sharing was kept', async () => {
      const made = await madeSharing(['private', false, false], undefined, false)

      expect(made).toEqual(['private', false, false])
    })
  })

  it('hands back the sessions a person moved off their slot', async () => {
    const EXTRA = 'aaaaaaaa-0000-4000-8000-000000000009'
    const LATE = 'aaaaaaaa-0000-4000-8000-00000000000a'
    stored()
    const respond = proxy.respond
    proxy.respond = (call) =>
      call.sql.includes('left join "series_merge_events"')
        ? [
            state(LATE, '2026-03-03T18:00:00.000Z', null),
            state(MADE, NEXT_TUESDAY, null),
            // On neither series' weekday: it goes to the one it was made for.
            state(EXTRA, NEXT_WEDNESDAY, ['inserted', PULL]),
          ]
        : respond(call)

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    const statements = batched()
    const moved = statements.filter((call) =>
      call.sql.startsWith('update "events" set "series_id"'),
    )
    expect(moved.map((call) => call.params)).toEqual([[PULL, USER, TARGET, LATE, EXTRA]])
    const written = statements.filter((call) => call.sql.startsWith('insert into "events"'))
    expect(written).toHaveLength(1)
    expect(written[0]!.params).toContain(NEXT_TUESDAY)
  })

  it('makes nothing again for a merged series that never generated', async () => {
    stored({
      target: targetOf([push({ until: LATER }), pull({ until: LATER })], {
        generatedThrough: null,
      }),
    })

    expect(await undoSeriesMergeFor(USER, { mergeId: MERGE })).toHaveProperty('data')

    expect(planSeriesGeneration).not.toHaveBeenCalled()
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
      'where ("series_merges"."id" = ? and "series_merges"."user_id" = ? and "series_merges"."undone_at" is null)',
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

  it('refuses unless the merged series’ events are as read, by their fingerprint', async () => {
    stored()

    await undoSeriesMergeFor(USER, { mergeId: MERGE })

    const fingerprint =
      '(select md5(string_agg(concat_ws(?, "fingerprinted"."id", "fingerprinted"."status", ' +
      'coalesce((extract(epoch from "fingerprinted"."start_at") * 1000)::bigint::text, ?), ' +
      'exists (select "id" from "check_ins" where "check_ins"."event_id" = "fingerprinted"."id")), ' +
      '? order by "fingerprinted"."id")) from "events" "fingerprinted" ' +
      'where ("fingerprinted"."user_id" = ? and "fingerprinted"."series_id" = ?))'
    const read = proxy.calls.find((call) => call.sql.includes('left join "series_merge_events"'))
    expect(shape(read!.sql)).toContain(fingerprint)
    const guard = batched().find((call) => call.sql.startsWith('with "claimed"'))
    expect(shape(guard!.sql)).toContain(`${fingerprint} is not distinct from ?`)
    expect(guard!.params).toEqual(expect.arrayContaining([USER, TARGET, FINGERPRINT]))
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

  // A first check-in on an occurrence locks its event and then its series, the
  // other way round from Undo, so Postgres may abort Undo to free the two.
  const driverError = (code: string): Error =>
    Object.assign(new Error('the batch failed'), { code })

  it.each([
    ['a deadlock as the driver throws it', driverError('40P01')],
    ['one wrapped as a cause', new DrizzleQueryError('batch', [], driverError('40P01'))],
    ['sharing changed since it was read', driverError('22012')],
  ])('answers %s as a change while undoing', async (_how, failure) => {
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

  function stored(target: Row | null, merge: Row = {}, rows: readonly Row[] = merged): void {
    proxy.respond = ({ sql }) => {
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

    const [merges, series] = proxy.calls
    expect(shape(merges!.sql)).toContain(
      'where ("series_merges"."user_id" = ? and "series_merges"."undone_at" is null and "series_merges"."target_series_id" in (?, ?))',
    )
    expect(merges!.params).toEqual([USER, TARGET, OTHER])
    expect(shape(series!.sql)).toContain(
      'where ("event_series"."user_id" = ? and "event_series"."id" in (?, ?, ?))',
    )
    expect(series!.params).toEqual([USER, TARGET, PUSH, PULL])
  })

  it('leaves out a merged series whose Undo is closed: edited since, or not made by its merge', async () => {
    stored(targetOf([push({ until: LATER }), pull({ until: LATER })], { startMinutes: START + 60 }))
    expect(await undoableMergesFor(USER, [TARGET])).toEqual(new Map())

    stored(targetOf([push({ until: LATER }), pull({ until: LATER })]), { targetCreated: false })
    expect(await undoableMergesFor(USER, [TARGET])).toEqual(new Map())
  })

  it('leaves out a merged series that is gone, or one with a source gone', async () => {
    stored(null)
    expect(await undoableMergesFor(USER, [TARGET])).toEqual(new Map())

    stored(targetOf([push({ until: LATER }), pull({ until: LATER })]), {}, [merged[0]!])
    expect(await undoableMergesFor(USER, [TARGET])).toEqual(new Map())
  })
})
