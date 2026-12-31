import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'

const orderBy = vi.hoisted(() => vi.fn())
const where = vi.hoisted(() => vi.fn<(condition: unknown) => object>(() => ({ orderBy })))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => ({
  db: { select: () => ({ from: () => ({ innerJoin: () => ({ where }) }) }) },
}))

import { getEntriesLoggedSinceFor } from './goals'

const SINCE = new Date('2031-03-12T10:00:00Z')

beforeEach(() => {
  vi.clearAllMocks()
})

it('reads only the entries of the person asked for', async () => {
  orderBy.mockResolvedValue(['row'])

  expect(await getEntriesLoggedSinceFor('owner', SINCE)).toEqual(['row'])
  const { sql, params } = new PgDialect().sqlToQuery(where.mock.calls[0]![0] as SQL)
  expect(sql).toContain('"measure_entries"."user_id" = $1')
  expect(params[0]).toBe('owner')
})
