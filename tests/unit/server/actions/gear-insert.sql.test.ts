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

beforeEach(() => {
  vi.clearAllMocks()
  proxy.calls.length = 0
  proxy.respond = ({ sql }) =>
    sql.startsWith('insert into') ? [[GEAR_ID, 'Yoga mat', 'stretch']] : []
  vi.mocked(auth).mockResolvedValue({ user: { id: USER } } as never)
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
})

it('sends one INSERT ... SELECT naming every user_gear column, in table order', async () => {
  const result = await addGear({ name: 'Yoga mat', group: 'stretch' })

  expect(logger.error).not.toHaveBeenCalled()
  expect(result).toEqual({ data: { id: GEAR_ID, name: 'Yoga mat', group: 'stretch' } })
  const inserts = proxy.calls.filter((call) => call.sql.startsWith('insert into'))
  expect(inserts).toHaveLength(1)
  const columns = Object.values(getTableColumns(userGear)).map((column) => `"${column.name}"`)
  expect(inserts[0]?.sql).toContain(`insert into "user_gear" (${columns.join(', ')}) select`)
})

it('files a new item under no series: the series link is a null uuid', async () => {
  await addGear({ name: 'Yoga mat', group: 'stretch' })

  const [insert] = proxy.calls.filter((call) => call.sql.startsWith('insert into'))
  expect(insert?.sql).toContain('null::uuid as "series_id"')
})
