// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'

// addGear's INSERT ... SELECT as the SQL that would reach Postgres (#758).
// gear.test.ts mocks drizzle and the schema, so it cannot see the builder's
// own rule: an insert-select must select every insertable column of the
// table, in table order, or drizzle throws before any SQL is sent. Here the
// real query builder runs on the pg-proxy driver, in the style of
// src/server/core/series.sql.test.ts; `respond` plays the database.

interface Call {
  readonly sql: string
  readonly params: readonly unknown[]
}

const proxy = vi.hoisted(() => ({
  calls: [] as Call[],
  respond: (() => []) as (call: Call) => unknown[][],
}))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    const call = { sql, params }
    proxy.calls.push(call)
    return { rows: proxy.respond(call) }
  })
  return { db }
})

import { getTableColumns } from 'drizzle-orm'
import { auth } from '@/auth'
import { userGear } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { addGear } from '@/server/actions/gear'

const USER = 'user-a'
const GEAR_ID = '5b0c1f0e-7a55-4b57-9d63-0d3c2a6f1e11'
const SERIES_ID = '0d9a3e52-4c1b-4f7e-9a51-6f2b8c3d4e5f'

function theInsert(): Call {
  const inserts = proxy.calls.filter((call) => call.sql.startsWith('insert into'))
  expect(inserts).toHaveLength(1)
  return inserts[0]!
}

beforeEach(() => {
  vi.clearAllMocks()
  proxy.calls.length = 0
  proxy.respond = ({ sql }) => (sql.startsWith('insert into') ? [[GEAR_ID, 'Yoga mat', null]] : [])
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
})

it('sends one INSERT ... SELECT naming every user_gear column, in table order', async () => {
  const result = await addGear({ name: 'Yoga mat' })

  expect(logger.error).not.toHaveBeenCalled()
  expect(result).toEqual({ data: { id: GEAR_ID, name: 'Yoga mat', seriesId: null } })
  const columns = Object.values(getTableColumns(userGear)).map((column) => `"${column.name}"`)
  expect(theInsert().sql).toContain(`insert into "user_gear" (${columns.join(', ')}) select`)
  expect(theInsert().sql).toContain('returning "id", "name", "series_id"')
})

it('files an item sent with no series under Other: a null series id, group other', async () => {
  await addGear({ name: 'Yoga mat' })

  const insert = theInsert()
  expect(insert.sql).toMatch(/\$(\d+)::text as "activity_group", \$(\d+)::uuid as "series_id"/)
  const [, groupAt, seriesAt] =
    /\$(\d+)::text as "activity_group", \$(\d+)::uuid as "series_id"/.exec(insert.sql)!
  expect(insert.params[Number(groupAt) - 1]).toBe('other')
  expect(insert.params[Number(seriesAt) - 1]).toBeNull()
  // No series named, so no series guard.
  expect(insert.sql).not.toContain('"event_series"')
})

it("binds a named series to the caller's own marked row inside the same statement", async () => {
  proxy.respond = ({ sql }) =>
    sql.startsWith('insert into') ? [[GEAR_ID, 'Yoga mat', SERIES_ID]] : []

  const result = await addGear({ name: 'Yoga mat', seriesId: SERIES_ID })

  expect(result).toEqual({ data: { id: GEAR_ID, name: 'Yoga mat', seriesId: SERIES_ID } })
  const insert = theInsert()
  const guard =
    /and exists \(select "id" from "event_series" where \("event_series"\."id" = \$(\d+) and "event_series"\."user_id" = \$(\d+) and "event_series"\."uses_gear" = \$(\d+)\)\)/.exec(
      insert.sql,
    )
  expect(guard).not.toBeNull()
  const [, idAt, userAt, marked] = guard!
  expect(insert.params[Number(idAt) - 1]).toBe(SERIES_ID)
  expect(insert.params[Number(userAt) - 1]).toBe(USER)
  expect(insert.params[Number(marked) - 1]).toBe(true)
  const [, seriesAt] = /\$(\d+)::uuid as "series_id"/.exec(insert.sql)!
  expect(insert.params[Number(seriesAt) - 1]).toBe(SERIES_ID)
})
