// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// "Add to series" (cybond-specs#46), as the SQL that would reach Postgres:
// every statement binds the caller, the locks and the guard lead the batch,
// and nothing names `series_id` in a write. The core runs over a real drizzle
// query builder on the pg-proxy driver, as series-merge.test.ts does. The rows
// themselves are proved in tests/integration/series-added.pg.test.ts. Invented
// fixtures only.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const BATCH = vi.hoisted(() => '-- batch')
const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
  batchError: null as Error | null,
}))

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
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

import { revalidatePath } from 'next/cache'
import { NOT_FOUND, SERIES_MERGED } from '@/lib/refusals'
import {
  ADD_TO_SERIES_LINKED,
  ADD_TO_SERIES_STALE,
  addToSeriesFor,
  takeOutOfSeriesFor,
  undoAddToSeriesFor,
} from '@/server/core/series-added'

const USER = 'user-a'
const SERIES = 'aaaaaaaa-0000-4000-8000-000000000001'
const ONE = 'aaaaaaaa-0000-4000-8000-000000000002'
const TWO = 'aaaaaaaa-0000-4000-8000-000000000003'
const ADD = 'aaaaaaaa-0000-4000-8000-000000000004'
const TOMORROW = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString()
const DEADLOCK = Object.assign(new Error('deadlock detected'), { code: '40P01' })
const OTHER_FAILURE = Object.assign(new Error('duplicate key'), { code: '23505' })

/** An event as the read before an add gets it: title, start, status, in a series, checked in, linked. */
const loose = (title: string, over: Partial<Record<number, unknown>> = {}): unknown[] =>
  Object.assign([title, TOMORROW, 'pending', false, false, false], over)

/** Plays the reads: the series as (merged into, linked), and the events. */
function stored(series: unknown[] | null, rows: unknown[][]): void {
  proxy.respond = ({ sql }) => {
    if (proxy.calls.some((call) => call.sql === BATCH)) return []
    if (sql.includes('from "event_series"')) return series === null ? [] : [series]
    return rows
  }
}

function batched(): Call[] {
  return proxy.calls.slice(proxy.calls.findIndex((call) => call.sql === BATCH) + 1)
}

beforeEach(() => {
  vi.resetAllMocks()
  proxy.calls = []
  proxy.respond = () => []
  proxy.batchError = null
})

describe('addToSeriesFor', () => {
  it('locks, guards, records and holds the sharing in one batch, all the caller’s', async () => {
    stored([null, false], [loose('Pool party'), loose('Race')])

    const result = await addToSeriesFor(USER, { seriesId: SERIES, eventIds: [ONE, TWO] })

    expect(result).toEqual({ data: { mergeId: expect.any(String), seriesId: SERIES, count: 2 } })
    const statements = batched()
    expect(statements.map(({ sql }) => sql.split(/ (?:where|\(|values|for)/)[0])).toEqual([
      'select "id" from "users"',
      'select "id" from "event_series"',
      'select "id" from "events"',
      'select',
      'insert into "series_merges"',
      'insert into "series_merge_events"',
      'update "events" set "visibility" =',
    ])
    expect(statements[3]!.sql).toContain(`'series_add_stale'`)
    for (const [at, { params }] of statements.entries()) {
      // The event records alone name no person: their merge record does.
      if (at !== 5) expect(params).toContain(USER)
    }
    for (const lock of statements.slice(1, 3)) expect(lock.sql).toMatch(/for update$/)
    const [, , , , record, events, held] = statements
    expect(record!.params).toContain(false)
    expect(events!.params.filter((value) => value === 'reparented')).toHaveLength(2)
    expect(held!.sql).not.toMatch(/"(?:series_id|updated_at)" =/)
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it.each([
    ['a series that is not the caller’s', null, [loose('Race')], NOT_FOUND],
    ['an event that is not the caller’s', [null, false], [], NOT_FOUND],
    ['a series merged into another', [ADD, false], [loose('Race')], SERIES_MERGED],
    ['a series from Google', [null, true], [loose('Race')], ADD_TO_SERIES_LINKED],
    [
      'an event with a check-in',
      [null, false],
      [loose('Race', { 4: true })],
      '“Race” already has a check-in.',
    ],
  ])('refuses %s and writes nothing', async (_, series, rows, error) => {
    stored(series, rows)

    expect(await addToSeriesFor(USER, { seriesId: SERIES, eventIds: [ONE] })).toEqual({ error })
    expect(proxy.calls.some((call) => call.sql === BATCH)).toBe(false)
  })

  it('answers a change in between, and throws any other failure', async () => {
    stored([null, false], [loose('Race')])
    proxy.batchError = DEADLOCK
    expect(await addToSeriesFor(USER, { seriesId: SERIES, eventIds: [ONE] })).toEqual({
      error: ADD_TO_SERIES_STALE,
    })
    expect(revalidatePath).not.toHaveBeenCalled()

    proxy.calls = []
    proxy.batchError = OTHER_FAILURE
    await expect(addToSeriesFor(USER, { seriesId: SERIES, eventIds: [ONE] })).rejects.toBe(
      OTHER_FAILURE,
    )
  })

  it('refuses input that names anything else', async () => {
    expect(await addToSeriesFor(USER, { seriesId: 'x', eventIds: [ONE] })).toHaveProperty(
      'error.fieldErrors.seriesId',
    )
    expect(proxy.calls).toEqual([])
  })
})

describe('undoAddToSeriesFor', () => {
  function recorded(): void {
    proxy.respond = ({ sql }) => {
      if (sql.startsWith('select "target_series_id"')) return [[SERIES]]
      if (sql.startsWith('select "id" from "events"')) return [[ONE], [TWO]]
      return []
    }
  }

  it('locks the series, then its events, gives the sharing back and drops the record', async () => {
    recorded()

    expect(await undoAddToSeriesFor(USER, { mergeId: ADD })).toEqual({ data: { count: 2 } })

    expect(proxy.calls[0]!.sql).toContain('"series_merges"."target_created" = $3')
    expect(proxy.calls[0]!.params).toEqual([ADD, USER, false])
    const [series, events, back, dropped] = batched()
    expect(series!.sql).toMatch(/^select "id" from "event_series" .* for update$/)
    expect(events!.sql).toMatch(/^select "id" from "events" .* for update$/)
    expect(back!.sql).toContain('and not before.sharing_set')
    expect(dropped!.sql).toMatch(/^delete from "series_merges" where /)
    expect(dropped!.params).toEqual([ADD, USER, false])
    for (const { params } of batched()) expect(params).toContain(USER)
  })

  it('answers Not found for a record that is not the caller’s add', async () => {
    expect(await undoAddToSeriesFor(USER, { mergeId: ADD })).toEqual({ error: NOT_FOUND })
    expect(batched()).toHaveLength(proxy.calls.length)
    expect(await undoAddToSeriesFor(USER, { mergeId: 'x' })).toHaveProperty('error.fieldErrors')
  })

  it('answers a deadlock in words, and throws any other failure', async () => {
    recorded()
    proxy.batchError = DEADLOCK
    expect(await undoAddToSeriesFor(USER, { mergeId: ADD })).toEqual({ error: ADD_TO_SERIES_STALE })
    proxy.batchError = OTHER_FAILURE
    await expect(undoAddToSeriesFor(USER, { mergeId: ADD })).rejects.toBe(OTHER_FAILURE)
  })
})

describe('takeOutOfSeriesFor', () => {
  it('drops the event’s record under the caller’s own adds alone', async () => {
    proxy.respond = () => [[ONE]]

    expect(await takeOutOfSeriesFor(USER, { eventId: ONE })).toEqual({ data: { eventId: ONE } })

    expect(proxy.calls).toHaveLength(1)
    expect(proxy.calls[0]!.sql).toContain(
      'where ("series_merge_events"."event_id" = $1 and "series_merge_events"."merge_id" in (select "id" from "series_merges" where ("series_merges"."user_id" = $2 and "series_merges"."target_created" = $3)))',
    )
    expect(proxy.calls[0]!.params).toEqual([ONE, USER, false])
    expect(revalidatePath).toHaveBeenCalledWith('/events')
  })

  it('answers Not found for an event that is in none', async () => {
    expect(await takeOutOfSeriesFor(USER, { eventId: ONE })).toEqual({ error: NOT_FOUND })
    expect(revalidatePath).not.toHaveBeenCalled()
    expect(await takeOutOfSeriesFor(USER, { eventId: 'x' })).toHaveProperty('error.fieldErrors')
  })
})
