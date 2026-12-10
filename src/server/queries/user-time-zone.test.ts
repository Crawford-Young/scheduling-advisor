import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'

const mockLimit = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())

vi.mock('@/db', () => ({ db: { select: mockSelect } }))

import { users } from '@/db/schema'
import { getStoredTimeZone } from './user-time-zone'

beforeEach(() => {
  vi.clearAllMocks()
  mockWhere.mockReturnValue({ limit: mockLimit })
  mockFrom.mockReturnValue({ where: mockWhere })
  mockSelect.mockReturnValue({ from: mockFrom })
})

describe('getStoredTimeZone', () => {
  it("reads the given user's stored zone and nothing else", async () => {
    mockLimit.mockResolvedValueOnce([{ timezone: 'America/New_York' }])
    expect(await getStoredTimeZone('user-1')).toBe('America/New_York')
    expect(mockSelect).toHaveBeenCalledWith({ timezone: users.timezone })
    expect(mockFrom).toHaveBeenCalledWith(users)
    const { sql, params } = new PgDialect().sqlToQuery(mockWhere.mock.calls[0]![0] as SQL)
    expect({ sql, params }).toEqual({ sql: '"users"."id" = $1', params: ['user-1'] })
    expect(mockLimit).toHaveBeenCalledWith(1)
  })

  it('answers the default when the row is gone', async () => {
    mockLimit.mockResolvedValueOnce([])
    expect(await getStoredTimeZone('user-1')).toBe('UTC')
  })
})
