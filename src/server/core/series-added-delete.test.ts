// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// A series' delete and the events added to it (cybond-specs#46), as the SQL
// that would reach Postgres. The rows are proved in
// tests/integration/series-added.pg.test.ts. Invented fixtures only.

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
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

// Its own test is listed-days.test.ts; here it shows its place in the batch and its condition.
vi.mock('@/server/google-import/listed-days', async () => {
  const { sql: raw } = await import('drizzle-orm')
  const { db } = await import('@/db')
  return {
    keepListedDays: (userId: string, left: SQL) =>
      db.execute(raw`select days where ${userId} is not null and ${left}`),
  }
})

import { sql, type SQL } from 'drizzle-orm'
import { NONE_ADDED } from '@/lib/series-added'
import { addedAtDelete, addedAtDeleteFor, deleteWithAdded } from '@/server/core/series-added-delete'

const USER = 'user-a'
const SERIES = 'aaaaaaaa-0000-4000-8000-000000000001'
const ONE = 'aaaaaaaa-0000-4000-8000-000000000002'
const NOW = new Date('2026-03-02T12:00:00.000Z')
const LATER = '2026-03-03T12:00:00.000Z'
const EARLIER = '2026-03-01T12:00:00.000Z'

beforeEach(() => {
  vi.resetAllMocks()
  proxy.calls = []
  proxy.respond = () => []
})

describe('addedAtDelete', () => {
  it('counts them, and names the ones "Delete the added events too" keeps', async () => {
    proxy.respond = () => [
      ['Checked in', LATER, 'pending', false, true],
      ['Done', LATER, 'completed', false, false],
      ['Fixed', LATER, 'pending', true, false],
      ['No date', null, 'pending', false, false],
      ['Past', EARLIER, 'pending', false, false],
      ['Pool party', LATER, 'pending', false, false],
    ]

    expect(await addedAtDelete(USER, SERIES, NOW)).toEqual({
      count: 6,
      deletable: 1,
      kept: ['Checked in', 'Done', 'Fixed', 'No date', 'Past'],
    })
    expect(proxy.calls).toHaveLength(1)
    expect(proxy.calls[0]!.params).toEqual([USER, USER, USER, SERIES, USER])
  })

  it('reads nothing for an id that is none', async () => {
    expect(await addedAtDeleteFor(USER, 'x')).toEqual(NONE_ADDED)
    expect(proxy.calls).toEqual([])
    expect(await addedAtDeleteFor(USER, SERIES)).toEqual(NONE_ADDED)
    expect(proxy.calls).toHaveLength(1)
  })
})

describe('deleteWithAdded', () => {
  const series = sql`"event_series"."id" = ${SERIES}`
  const answers =
    (locked: unknown[][]) =>
    ({ sql: text }: Call): unknown[][] =>
      text.startsWith('select "id" from "event_series"')
        ? locked
        : text.startsWith('delete from "events"')
          ? [[ONE]]
          : text.startsWith('delete from "event_series"')
            ? [[SERIES]]
            : []

  it('deletes both kinds when told to, each only while the series goes too', async () => {
    proxy.respond = answers([[SERIES]])

    const result = await deleteWithAdded(USER, SERIES, NOW, {
      series,
      occurrences: sql`"events"."title" = 'its own'`,
      added: 'delete',
    })

    expect(result).toEqual({
      upcomingRemoved: [{ id: ONE }],
      addedRemoved: 1,
      removed: [{ id: SERIES }],
    })
    expect(proxy.calls.map((call) => call.sql.split(/ (?:where|\()/)[0])).toEqual([
      'select "id" from "users"',
      'select "id" from "event_series"',
      'delete from "events"',
      'delete from "events"',
      'select days',
      'delete from "series_merges"',
      'delete from "event_series"',
    ])
    const [, , , added, days, records] = proxy.calls
    const goes = 'exists (select "id" from "event_series" where "event_series"."id" = '
    expect(added!.sql).toContain(
      '"events"."status" = $6 and "events"."start_at" > $7 and "events"."fixed" = $8 and not exists',
    )
    expect(added!.sql).toContain(goes)
    expect(added!.params).toEqual(
      expect.arrayContaining([USER, SERIES, 'pending', NOW.toISOString(), false]),
    )
    expect(days!.sql).toContain(goes)
    expect(days!.params).toEqual(expect.arrayContaining([USER, SERIES]))
    expect(records!.sql).toContain('not "series_merges"."target_created"')
    expect(records!.sql).toContain(goes)
  })

  it('takes no event when both kinds are kept, and reports none for a series that is gone', async () => {
    proxy.respond = answers([])

    const result = await deleteWithAdded(USER, SERIES, NOW, {
      series,
      occurrences: null,
      added: 'keep',
    })

    expect(result.upcomingRemoved).toEqual([])
    const deletes = proxy.calls.filter((call) => call.sql.startsWith('delete from "events"'))
    expect(deletes.map((call) => call.sql.split(' returning')[0])).toEqual([
      'delete from "events" where false',
      'delete from "events" where false',
    ])
  })
})
