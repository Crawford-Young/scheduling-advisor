// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The sweep's write, as the SQL that would reach Postgres (#386,
// cybond-specs#53). A sweep reads its series, plans their occurrences, then
// writes; a rule edit can land in between. Each series' INSERT must therefore
// depend, in the same statement, on a compare-and-set of that series row as
// the sweep read it. The sweep writes every series in one statement of each
// kind (with rows, and the mark alone), so its statement count does not grow
// with its series. Runs over a real drizzle query builder on the pg-proxy
// driver, in the style of src/server/core/series.sql.test.ts; `respond` plays
// the database.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[],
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
  return { db: { execute } }
})

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))

import { logger } from '@/lib/logger'
import { MAX_STATEMENT_PARAMS, writeGuardedGenerations } from '@/server/guarded-generation'

const USER = 'user-a'
const SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const OTHER = '22222222-2222-4222-8222-bbbbbbbbbbbb'
const THIRD = '33333333-3333-4333-8333-cccccccccccc'
/** The series row as the sweep read it. */
const READ_UPDATED_AT = new Date('2026-01-02T03:04:05.678Z')
const READ_MARK = new Date('2026-01-05T00:00:00.000Z')
const NEXT_MARK = new Date('2026-03-02T00:00:00.000Z')
const VERSION = { id: SERIES, updatedAt: READ_UPDATED_AT, generatedThrough: READ_MARK }
/** A claim's own bound values: the series id, its stamp and mark as read, and the new mark. */
const CLAIM_PARAMS = 4

function occurrence(startAt: string, endAt: string, seriesId = SERIES) {
  return {
    userId: USER,
    seriesId,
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
/** Each row binds its series' claim id and its nine columns. */
const ROW_PARAMS = 1 + Object.keys(ROWS[0]!).length

/** One line, single spaces, every parameter `$N`: the statement without its layout. */
function shape(sql: string): string {
  return sql.replace(/\s+/g, ' ').replace(/\$\d+/g, '$N').trim()
}

const CLAIM_TUPLE =
  '($N::uuid, $N::timestamp, $N::timestamp with time zone, $N::timestamp with time zone)'

/**
 * The compare-and-set of every claimed series row against the version the
 * sweep read: same `updated_at` and same mark, both to the millisecond.
 */
function claimFrom(tuples: number): string {
  return (
    `from (values ${Array.from({ length: tuples }, () => CLAIM_TUPLE).join(', ')}) ` +
    'as claim (id, read_updated_at, read_generated_through, generated_through) ' +
    'where "event_series"."id" = claim.id ' +
    'and date_trunc(\'milliseconds\', "event_series"."updated_at") = claim.read_updated_at ' +
    'and date_trunc(\'milliseconds\', "event_series"."generated_through") ' +
    'is not distinct from claim.read_generated_through ' +
    'returning "event_series"."id"'
  )
}

const SEED_TUPLE =
  '($N::uuid, $N::text, $N::uuid, $N::text, $N::text, $N::boolean, $N::jsonb, ' +
  '$N::timestamp with time zone, $N::timestamp with time zone, $N::text)'
const COLUMNS = [
  '"user_id"',
  '"series_id"',
  '"title"',
  '"description"',
  '"fixed"',
  '"details"',
  '"start_at"',
  '"end_at"',
  '"status"',
]

/**
 * A claim that inserts stamps `updated_at` monotonically, by the database's
 * clock (#473): never the stamp the sweep read, so a second sweep that read
 * the same row fails its own guard even within the same millisecond. Each
 * seed carries its series' id, and is inserted only when that series was
 * claimed by the same statement.
 */
function guardedInsert(claims: number, seeds: number): string {
  return (
    'with claimed as (update "event_series" set "generated_through" = claim.generated_through, ' +
    '"updated_at" = greatest(now() at time zone \'utc\', "event_series"."updated_at" + interval \'1 millisecond\') ' +
    `${claimFrom(claims)}), ` +
    `inserted as (insert into "events" (${COLUMNS.join(', ')}) ` +
    `select ${COLUMNS.map((column) => `seed.${column}`).join(', ')} ` +
    `from (values ${Array.from({ length: seeds }, () => SEED_TUPLE).join(', ')}) ` +
    `as seed (claim_id, ${COLUMNS.join(', ')}) ` +
    'where seed.claim_id in (select id from claimed)) ' +
    'select id from claimed'
  )
}

/**
 * The claim with no occurrence due (#529): the same compare-and-set, moving the
 * mark alone. It leaves `updated_at` as it was, so an unbounded series whose
 * mark moves every sweep is not stamped by every sweep.
 */
function markOnlyClaim(claims: number): string {
  return `update "event_series" set "generated_through" = claim.generated_through ${claimFrom(claims)}`
}

const CLAIMED_ALL = (call: Call): unknown[] => {
  const ids = [SERIES, OTHER, THIRD].filter((id) => call.params.includes(id))
  return ids.map((id) => ({ id }))
}

beforeEach(() => {
  proxy.calls.length = 0
  proxy.respond = () => []
  vi.mocked(logger.error).mockClear()
})

describe('writeGuardedGenerations', () => {
  it('inserts the occurrences in the same statement that takes the series row as read', async () => {
    proxy.respond = () => [{ id: SERIES }]

    const result = await writeGuardedGenerations([
      { series: VERSION, plan: { rows: ROWS, generatedThrough: NEXT_MARK } },
    ])

    expect(result).toEqual([{ claimed: true, inserted: 2 }])
    // One statement: nothing can land between the claim and the INSERT.
    expect(proxy.calls).toHaveLength(1)
    expect(shape(proxy.calls[0]!.sql)).toBe(guardedInsert(1, 2))
  })

  it('binds the series version the sweep read, and every value as its column stores it', async () => {
    proxy.respond = () => [{ id: SERIES }]

    await writeGuardedGenerations([
      { series: VERSION, plan: { rows: ROWS, generatedThrough: NEXT_MARK } },
    ])

    const params = proxy.calls[0]!.params
    // No bound stamp: `updated_at` is the database's own (#473).
    expect(params.slice(0, CLAIM_PARAMS)).toEqual([
      SERIES,
      READ_UPDATED_AT.toISOString(),
      READ_MARK.toISOString(),
      NEXT_MARK.toISOString(),
    ])
    expect(params.slice(CLAIM_PARAMS, CLAIM_PARAMS + ROW_PARAMS)).toEqual([
      SERIES,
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
    expect(params).toHaveLength(CLAIM_PARAMS + 2 * ROW_PARAMS)
  })

  it('reports a lost claim when the series changed since the read: nothing was inserted', async () => {
    // Postgres answers no row: the guard failed, so `claimed` is empty and the
    // INSERT's `where seed.claim_id in` selected nothing.
    const result = await writeGuardedGenerations([
      { series: VERSION, plan: { rows: ROWS, generatedThrough: NEXT_MARK } },
    ])

    expect(result).toEqual([{ claimed: false, inserted: 0 }])
    expect(proxy.calls).toHaveLength(1)
  })

  it('matches a series never generated: a null mark compares as not distinct', async () => {
    await writeGuardedGenerations([
      {
        series: { ...VERSION, generatedThrough: null },
        plan: { rows: [], generatedThrough: NEXT_MARK },
      },
    ])

    expect(proxy.calls[0]!.params[2]).toBeNull()
  })

  it('with no occurrence due, only moves the mark, still as a compare-and-set', async () => {
    proxy.respond = () => [{ id: SERIES }]

    const result = await writeGuardedGenerations([
      { series: VERSION, plan: { rows: [], generatedThrough: NEXT_MARK } },
    ])

    expect(result).toEqual([{ claimed: true, inserted: 0 }])
    expect(proxy.calls).toHaveLength(1)
    // No `updated_at` in the SET (#529): the guard still compares the one read.
    expect(shape(proxy.calls[0]!.sql)).toBe(markOnlyClaim(1))
    expect(proxy.calls[0]!.params).toEqual([
      SERIES,
      READ_UPDATED_AT.toISOString(),
      READ_MARK.toISOString(),
      NEXT_MARK.toISOString(),
    ])
  })

  it('with no occurrence due and the series changed, leaves the mark alone', async () => {
    const result = await writeGuardedGenerations([
      { series: VERSION, plan: { rows: [], generatedThrough: NEXT_MARK } },
    ])

    expect(result).toEqual([{ claimed: false, inserted: 0 }])
  })

  it('sends nothing when no series has anything to write', async () => {
    expect(await writeGuardedGenerations([])).toEqual([])
    expect(proxy.calls).toHaveLength(0)
  })
})

describe('writeGuardedGenerations, many series at once (cybond-specs#53)', () => {
  const other = { id: OTHER, updatedAt: READ_UPDATED_AT, generatedThrough: null }
  const third = { id: THIRD, updatedAt: READ_UPDATED_AT, generatedThrough: READ_MARK }
  const otherRows = [
    occurrence('2026-01-13T10:00:00.000Z', '2026-01-13T11:00:00.000Z', OTHER),
    occurrence('2026-01-14T10:00:00.000Z', '2026-01-14T11:00:00.000Z', OTHER),
    occurrence('2026-01-15T10:00:00.000Z', '2026-01-15T11:00:00.000Z', OTHER),
  ]

  it('writes every series with rows in one statement and every mark alone in one more', async () => {
    proxy.respond = CLAIMED_ALL

    const result = await writeGuardedGenerations([
      { series: other, plan: { rows: otherRows, generatedThrough: NEXT_MARK } },
      { series: third, plan: { rows: [], generatedThrough: NEXT_MARK } },
      { series: VERSION, plan: { rows: ROWS, generatedThrough: NEXT_MARK } },
    ])

    // Answered in the order asked.
    expect(result).toEqual([
      { claimed: true, inserted: 3 },
      { claimed: true, inserted: 0 },
      { claimed: true, inserted: 2 },
    ])
    expect(proxy.calls.map((call) => shape(call.sql))).toEqual([
      guardedInsert(2, 5),
      markOnlyClaim(1),
    ])
  })

  it('counts each series by its own claim: one that changed gets nothing, the rest are written', async () => {
    // Postgres claims only OTHER: SERIES changed since the sweep read it.
    proxy.respond = () => [{ id: OTHER }]

    const result = await writeGuardedGenerations([
      { series: VERSION, plan: { rows: ROWS, generatedThrough: NEXT_MARK } },
      { series: other, plan: { rows: otherRows, generatedThrough: NEXT_MARK } },
    ])

    expect(result).toEqual([
      { claimed: false, inserted: 0 },
      { claimed: true, inserted: 3 },
    ])
  })

  it('binds each series’ seeds with its own claim id, the series in id order', async () => {
    proxy.respond = CLAIMED_ALL

    await writeGuardedGenerations([
      { series: other, plan: { rows: otherRows.slice(0, 1), generatedThrough: NEXT_MARK } },
      { series: VERSION, plan: { rows: ROWS.slice(0, 1), generatedThrough: NEXT_MARK } },
    ])

    const params = proxy.calls[0]!.params
    // The claims, then the seeds, each in series id order: two sweeps lock rows alike.
    expect(params[0]).toBe(SERIES)
    expect(params[CLAIM_PARAMS]).toBe(OTHER)
    expect(params[2 * CLAIM_PARAMS]).toBe(SERIES)
    expect(params[2 * CLAIM_PARAMS + ROW_PARAMS]).toBe(OTHER)
    expect(params[2 * CLAIM_PARAMS + ROW_PARAMS + 2]).toBe(OTHER)
  })

  it('splits a write past the parameter budget between statements, never one series’ rows', async () => {
    proxy.respond = CLAIMED_ALL
    // Each series alone fits; any two together pass the budget.
    const rowsPerSeries = Math.ceil(MAX_STATEMENT_PARAMS / 2 / ROW_PARAMS)
    const many = (seriesId: string) =>
      Array.from({ length: rowsPerSeries }, (_, index) => {
        const start = new Date(Date.UTC(2026, 0, 12) + index * 60_000)
        return occurrence(start.toISOString(), start.toISOString(), seriesId)
      })

    const result = await writeGuardedGenerations([
      { series: VERSION, plan: { rows: many(SERIES), generatedThrough: NEXT_MARK } },
      { series: other, plan: { rows: many(OTHER), generatedThrough: NEXT_MARK } },
      { series: third, plan: { rows: [], generatedThrough: NEXT_MARK } },
    ])

    expect(result).toEqual([
      { claimed: true, inserted: rowsPerSeries },
      { claimed: true, inserted: rowsPerSeries },
      { claimed: true, inserted: 0 },
    ])
    expect(proxy.calls.map((call) => shape(call.sql))).toEqual([
      guardedInsert(1, rowsPerSeries),
      guardedInsert(1, rowsPerSeries),
      markOnlyClaim(1),
    ])
    for (const call of proxy.calls) {
      expect(call.params.length).toBeLessThanOrEqual(MAX_STATEMENT_PARAMS)
    }
  })

  it('keeps marks alone in one statement up to the budget', async () => {
    proxy.respond = CLAIMED_ALL
    const claims = Math.floor(MAX_STATEMENT_PARAMS / CLAIM_PARAMS) + 1
    const writes = Array.from({ length: claims }, (_, index) => ({
      series: { ...VERSION, id: `${String(index).padStart(8, '0')}-0000-4000-8000-000000000000` },
      plan: { rows: [], generatedThrough: NEXT_MARK },
    }))

    await writeGuardedGenerations(writes)

    expect(proxy.calls.map((call) => call.params.length)).toEqual([
      (claims - 1) * CLAIM_PARAMS,
      CLAIM_PARAMS,
    ])
  })
})

describe('writeGuardedGenerations, a series whose own write fails', () => {
  const other = { id: OTHER, updatedAt: READ_UPDATED_AT, generatedThrough: null }
  const third = { id: THIRD, updatedAt: READ_UPDATED_AT, generatedThrough: READ_MARK }
  const otherRows = [
    occurrence('2026-01-13T10:00:00.000Z', '2026-01-13T11:00:00.000Z', OTHER),
    occurrence('2026-01-14T10:00:00.000Z', '2026-01-14T11:00:00.000Z', OTHER),
    occurrence('2026-01-15T10:00:00.000Z', '2026-01-15T11:00:00.000Z', OTHER),
  ]
  const FAILED = 'Series generation failed: the series was left as it was'

  /** A failure of one row's own, its message naming a title as a driver's may. */
  class RowFailure extends Error {
    override name = 'RowFailure'
  }

  /** Every statement that binds `bad` fails; the rest claim every series they name. */
  function failingOn(bad: string): (call: Call) => unknown[] {
    return (call) => {
      if (call.params.includes(bad)) throw new RowFailure('check constraint failed for "Gym"')
      return CLAIMED_ALL(call)
    }
  }

  it('retries a failed shared statement one series at a time: the rest still generate', async () => {
    proxy.respond = failingOn(SERIES)

    const result = await writeGuardedGenerations([
      { series: other, plan: { rows: otherRows, generatedThrough: NEXT_MARK } },
      { series: VERSION, plan: { rows: ROWS, generatedThrough: NEXT_MARK } },
    ])

    expect(result).toEqual([
      { claimed: true, inserted: 3 },
      { claimed: false, inserted: 0 },
    ])
    // The shared statement, then each series alone, in id order.
    expect(proxy.calls.map((call) => shape(call.sql))).toEqual([
      guardedInsert(2, 5),
      guardedInsert(1, 2),
      guardedInsert(1, 3),
    ])
    // The bad series is reported by its id and the error's name: no title, no statement.
    expect(logger.error).toHaveBeenCalledTimes(1)
    expect(logger.error).toHaveBeenCalledWith({ seriesId: SERIES, errorName: 'RowFailure' }, FAILED)
    expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain('Gym')
  })

  it('retries a failed mark-only claim one series at a time', async () => {
    proxy.respond = failingOn(THIRD)

    const result = await writeGuardedGenerations([
      { series: third, plan: { rows: [], generatedThrough: NEXT_MARK } },
      { series: VERSION, plan: { rows: [], generatedThrough: NEXT_MARK } },
    ])

    expect(result).toEqual([
      { claimed: false, inserted: 0 },
      { claimed: true, inserted: 0 },
    ])
    expect(proxy.calls.map((call) => shape(call.sql))).toEqual([
      markOnlyClaim(2),
      markOnlyClaim(1),
      markOnlyClaim(1),
    ])
    expect(logger.error).toHaveBeenCalledWith({ seriesId: THIRD, errorName: 'RowFailure' }, FAILED)
  })

  it('reports a lone series’ failed statement without sending it again', async () => {
    proxy.respond = failingOn(SERIES)

    const result = await writeGuardedGenerations([
      { series: VERSION, plan: { rows: ROWS, generatedThrough: NEXT_MARK } },
      { series: third, plan: { rows: [], generatedThrough: NEXT_MARK } },
    ])

    expect(result).toEqual([
      { claimed: false, inserted: 0 },
      { claimed: true, inserted: 0 },
    ])
    expect(proxy.calls.map((call) => shape(call.sql))).toEqual([
      guardedInsert(1, 2),
      markOnlyClaim(1),
    ])
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('sends nothing more and reports nothing when the shared statement succeeds', async () => {
    proxy.respond = CLAIMED_ALL

    await writeGuardedGenerations([
      { series: other, plan: { rows: otherRows, generatedThrough: NEXT_MARK } },
      { series: VERSION, plan: { rows: ROWS, generatedThrough: NEXT_MARK } },
    ])

    expect(proxy.calls).toHaveLength(1)
    expect(logger.error).not.toHaveBeenCalled()
  })
})

describe('writeGuardedGenerations, the id order', () => {
  it('orders the series by plain code units, whatever the locale would say', async () => {
    // A locale's collation puts `aaaa…` before `BBBB…`; their code units do not.
    const lower = { ...VERSION, id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }
    const upper = { ...VERSION, id: 'BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB' }

    await writeGuardedGenerations([
      { series: lower, plan: { rows: [], generatedThrough: NEXT_MARK } },
      { series: upper, plan: { rows: [], generatedThrough: NEXT_MARK } },
    ])

    const params = proxy.calls[0]!.params
    expect(params[0]).toBe(upper.id)
    expect(params[CLAIM_PARAMS]).toBe(lower.id)
  })
})
