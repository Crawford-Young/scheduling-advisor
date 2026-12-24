import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { beforeEach, expect, it, vi } from 'vitest'

const orderBy = vi.hoisted(() => vi.fn())
const where = vi.hoisted(() => vi.fn<(condition: unknown) => object>(() => ({ orderBy })))

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => ({
  db: { select: () => ({ from: () => ({ innerJoin: () => ({ where }) }) }) },
}))

import { auth } from '@/auth'
import { getEntriesLoggedSince } from './goals'

const SINCE = new Date('2031-03-12T10:00:00Z')

beforeEach(() => {
  vi.clearAllMocks()
})

it('reads only the session user’s entries', async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: 'owner' } } as never)
  orderBy.mockResolvedValue(['row'])

  expect(await getEntriesLoggedSince(SINCE)).toEqual(['row'])
  const { sql, params } = new PgDialect().sqlToQuery(where.mock.calls[0]![0] as SQL)
  expect(sql).toContain('"measure_entries"."user_id" = $1')
  expect(params[0]).toBe('owner')
})

it('reads nothing when signed out', async () => {
  vi.mocked(auth).mockResolvedValue(null as never)

  expect(await getEntriesLoggedSince(SINCE)).toEqual([])
  expect(where).not.toHaveBeenCalled()
})
