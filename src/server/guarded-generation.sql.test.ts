// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The sweep's write for one series, as the SQL that would reach Postgres
// (#386). A sweep reads a series, plans its occurrences, then writes; a rule
// edit can land in between. The write must therefore be ONE statement whose
// INSERT depends on a compare-and-set of the series row as the sweep read it.
// Runs over a real drizzle query builder on the pg-proxy driver, in the style
// of src/server/core/series.sql.test.ts; `respond` plays the database.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
}))

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    const call = { sql, params }
    proxy.calls.push(call)
    return { rows: proxy.respond(call) }
  })
  // neon-http's `execute` answers `{ rows }`; pg-proxy's answers the rows.
  const execute = async (query: Parameters<typeof db.execute>[0]): Promise<unknown> => ({
    rows: await db.execute(query),
  })
  return { db: { update: db.update.bind(db), execute } }
})

import { writeGuardedGeneration } from '@/server/guarded-generation'

const USER = 'user-a'
const SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
/** The series row as the sweep read it. */
const READ_UPDATED_AT = new Date('2026-01-02T03:04:05.678Z')
const READ_MARK = new Date('2026-01-05T00:00:00.000Z')
const NEXT_MARK = new Date('2026-03-02T00:00:00.000Z')
const VERSION = { id: SERIES, updatedAt: READ_UPDATED_AT, generatedThrough: READ_MARK }

function occurrence(startAt: string, endAt: string) {
  return {
    userId: USER,
    seriesId: SERIES,
    title: 'Gym',
    description: null,
    fixed: false,
    details: [],
    startAt: new Date(startAt),
    endAt: new Date(endAt),
    status: 'pending' as const,
  }
}

const ROWS = [
  occurrence('2026-01-12T10:00:00.000Z', '2026-01-12T11:00:00.000Z'),
  occurrence('2026-01-19T10:00:00.000Z', '2026-01-19T11:00:00.000Z'),
]

/** One line, single spaces: the statement without its layout. */
function shape(sql: string): string {
  return sql.replace(/\s+/g, ' ').trim()
}

/**
 * A claim that inserts stamps `updated_at` monotonically, by the database's
 * clock (#473): never the stamp the sweep read, so a second sweep that read
 * the same row fails its own guard even within the same millisecond.
 */
const CLAIM =
  'update "event_series" set "generated_through" = $1, ' +
  '"updated_at" = greatest(now() at time zone \'utc\', "event_series"."updated_at" + interval \'1 millisecond\') ' +
  'where "event_series"."id" = $2 ' +
  'and date_trunc(\'milliseconds\', "event_series"."updated_at") = $3::timestamp ' +
  'and date_trunc(\'milliseconds\', "event_series"."generated_through") is not distinct from $4::timestamp with time zone ' +
  'returning "id"'

/**
 * The claim with no occurrence due (#529): the same compare-and-set, moving the
 * mark alone. It leaves `updated_at` as it was, so an unbounded series whose
 * mark moves every sweep is not stamped by every sweep.
 */
const MARK_ONLY_CLAIM =
  'update "event_series" set "generated_through" = $1 ' +
  'where "event_series"."id" = $2 ' +
  'and date_trunc(\'milliseconds\', "event_series"."updated_at") = $3::timestamp ' +
  'and date_trunc(\'milliseconds\', "event_series"."generated_through") is not distinct from $4::timestamp with time zone ' +
  'returning "id"'

beforeEach(() => {
  proxy.calls.length = 0
  proxy.respond = () => []
})

describe('writeGuardedGeneration', () => {
  it('inserts the occurrences in the same statement that takes the series row as read', async () => {
    proxy.respond = () => [['e1'], ['e2']]

    const result = await writeGuardedGeneration(VERSION, {
      rows: ROWS,
      generatedThrough: NEXT_MARK,
    })

    expect(result).toEqual({ claimed: true, inserted: 2 })
    // One statement: nothing can land between the claim and the INSERT.
    expect(proxy.calls).toHaveLength(1)
    const tuple =
      '($N::text, $N::uuid, $N::text, $N::text, $N::boolean, $N::jsonb, ' +
      '$N::timestamp with time zone, $N::timestamp with time zone, $N::text)'
    expect(shape(proxy.calls[0]!.sql).replace(/\$(?:[5-9]|\d\d)/g, '$N')).toBe(
      `with claimed as (${CLAIM}) ` +
        'insert into "events" ("user_id", "series_id", "title", "description", "fixed", ' +
        '"details", "start_at", "end_at", "status") ' +
        `select seed.* from (values ${tuple}, ${tuple}) as seed ` +
        'where exists (select 1 from claimed) returning "id"',
    )
  })

  it('binds the series version the sweep read, and every value as its column stores it', async () => {
    proxy.respond = () => [['e1'], ['e2']]

    await writeGuardedGeneration(VERSION, { rows: ROWS, generatedThrough: NEXT_MARK })

    const params = proxy.calls[0]!.params
    // No bound stamp: `updated_at` is the database's own (#473).
    expect(params.slice(0, 4)).toEqual([
      NEXT_MARK.toISOString(),
      SERIES,
      READ_UPDATED_AT.toISOString(),
      READ_MARK.toISOString(),
    ])
    expect(params.slice(4, 13)).toEqual([
      USER,
      SERIES,
      'Gym',
      null,
      false,
      '[]',
      '2026-01-12T10:00:00.000Z',
      '2026-01-12T11:00:00.000Z',
      'pending',
    ])
    expect(params).toHaveLength(4 + 2 * 9)
  })

  it('reports a lost claim when the series changed since the read: nothing was inserted', async () => {
    // Postgres answers no row: the guard failed, so `claimed` is empty and the
    // INSERT's `where exists` selected nothing.
    proxy.respond = () => []

    const result = await writeGuardedGeneration(VERSION, {
      rows: ROWS,
      generatedThrough: NEXT_MARK,
    })

    expect(result).toEqual({ claimed: false, inserted: 0 })
    expect(proxy.calls).toHaveLength(1)
  })

  it('matches a series never generated: a null mark compares as not distinct', async () => {
    await writeGuardedGeneration(
      { ...VERSION, generatedThrough: null },
      { rows: [], generatedThrough: NEXT_MARK },
    )

    expect(proxy.calls[0]!.params[3]).toBeNull()
  })

  it('with no occurrence due, only moves the mark, still as a compare-and-set', async () => {
    proxy.respond = () => [[SERIES]]

    const result = await writeGuardedGeneration(VERSION, { rows: [], generatedThrough: NEXT_MARK })

    expect(result).toEqual({ claimed: true, inserted: 0 })
    expect(proxy.calls).toHaveLength(1)
    // No `updated_at` in the SET (#529): the guard still compares the one read.
    expect(shape(proxy.calls[0]!.sql)).toBe(MARK_ONLY_CLAIM)
    expect(proxy.calls[0]!.params).toEqual([
      NEXT_MARK.toISOString(),
      SERIES,
      READ_UPDATED_AT.toISOString(),
      READ_MARK.toISOString(),
    ])
  })

  it('with no occurrence due and the series changed, leaves the mark alone', async () => {
    const result = await writeGuardedGeneration(VERSION, { rows: [], generatedThrough: NEXT_MARK })

    expect(result).toEqual({ claimed: false, inserted: 0 })
  })
})
