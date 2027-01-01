// @vitest-environment node
import { sql } from 'drizzle-orm'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The days of imported sessions a person deletes (cybond-specs#91), as the SQL
// that would reach Postgres. pg-proxy has no batch, so the mock marks where one
// begins and sends its statements in order. What the rows end up as on a real
// Postgres is tests/integration/import-origin.pg.test.ts.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const BATCH = vi.hoisted(() => '-- batch')
const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  rows: [] as unknown[][][],
  fails: null as Error | null,
}))
const log = vi.hoisted(() => ({ error: vi.fn() }))

vi.mock('@/lib/logger', () => ({ logger: log }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    proxy.calls.push({ sql, params })
    if (proxy.fails) throw proxy.fails
    return { rows: proxy.rows.shift() ?? [] }
  })
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    proxy.calls.push({ sql: BATCH, params: [] })
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

import { deleteSessions, noteDeleted } from '@/server/delete-sessions'

const USER = 'user-a'
const KEY = 'google-series'
const DAY = '2027-01-04'
const row = (id: string, importKeys: string[] | null, importDay: string | null) => ({
  id,
  importKeys,
  importDay,
})

beforeEach(() => {
  proxy.calls.length = 0
  proxy.rows.length = 0
  proxy.fails = null
  log.error.mockReset()
})

describe('deleteSessions', () => {
  const ids = ['e1', 'e2']

  it('locks the series, then deletes and notes in one batch, and answers what went', async () => {
    proxy.rows.push([], [['e1']])

    expect(await deleteSessions(USER, ids)).toEqual([{ id: 'e1' }])

    expect(proxy.calls).toHaveLength(3)
    const [batch, lock, write] = proxy.calls
    expect(batch!.sql).toBe(BATCH)
    expect(lock!.sql).toMatch(/^select "id" from "event_series" where .* for update$/)
    expect(lock!.sql).toContain('order by "event_series"."id" asc')
    expect(write!.sql).toContain('delete from "events" where ("events"."user_id" = $1')
    expect(write!.sql).toContain('update "event_series" set')
  })

  it('holds the delete to the caller’s condition, and never locks a session before the series', async () => {
    await deleteSessions(USER, ids, sql`(select count(*) from locked) = 2`)

    const [, lock, write] = proxy.calls
    expect(lock!.sql).not.toContain('locked')
    expect(write!.sql).toContain('(select count(*) from locked) = 2) returning')
  })

  it('names the person in every part', async () => {
    await deleteSessions(USER, ids)

    const [, lock, write] = proxy.calls
    expect(lock!.sql.match(/"user_id" = \$/g)).toHaveLength(2)
    // The delete, the other sessions of the day, and the series.
    expect(write!.sql.match(/user_id"? = \$/g)).toHaveLength(3)
    expect(write!.params.filter((param) => param === USER)).toHaveLength(3)
  })
})

describe('noteDeleted', () => {
  it('sends nothing for sessions of the person’s own, or with no known day or event', async () => {
    await noteDeleted(USER, [])
    await noteDeleted(USER, [row('own', null, null), row('no-key', [], DAY), row('e', [KEY], null)])

    expect(proxy.calls).toEqual([])
  })

  it('notes the days of the rest in one batch, for the person’s own series', async () => {
    await noteDeleted(USER, [row('own', null, null), row('e1', [KEY], DAY)])

    expect(proxy.calls.map(({ sql }) => sql.slice(0, 11))).toEqual([
      BATCH,
      'select "id"',
      'with "empti',
    ])
    const gone = JSON.stringify([{ id: 'e1', import_keys: [KEY], import_day: DAY }])
    for (const { sql, params } of proxy.calls.slice(1)) {
      expect(sql).not.toContain('delete from')
      expect(sql).toContain('"event_series"."user_id" = $')
      expect(params).toContain(USER)
      expect(params).toContain(gone)
    }
  })

  it('leaves the delete standing when it fails, and logs the error’s name only', async () => {
    proxy.fails = new Error(`refused: ${KEY}`)

    await expect(noteDeleted(USER, [row('e1', [KEY], DAY)])).resolves.toBeUndefined()

    expect(log.error).toHaveBeenCalledWith(
      { userId: USER, errorName: 'Error' },
      'Deleted days not noted',
    )
  })
})
