// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { conversations } from '@/db/schema'

// The weekly conversation clean-up: ONE delete of every conversation past its
// expiry or soft-deleted, its row count logged and handed back for the cron
// route's answer. The schedule itself lives in .github/workflows/cron.yml.

const where = vi.hoisted(() => vi.fn())
const del = vi.hoisted(() => vi.fn(() => ({ where })))
const logger = vi.hoisted(() => ({ info: vi.fn() }))

vi.mock('@/db', () => ({ db: { delete: del } }))
vi.mock('@/lib/logger', () => ({ logger }))

import { cleanupConversations } from './cleanup-conversations'

const NOW = new Date('2026-12-06T03:00:00.000Z')

function whereSql(): { readonly sql: string; readonly params: readonly unknown[] } {
  const condition = where.mock.calls[0]?.[0] as SQL
  return new PgDialect().sqlToQuery(condition)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: NOW })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('cleanupConversations', () => {
  it('deletes expired or soft-deleted conversations in one statement and returns the count', async () => {
    where.mockResolvedValueOnce({ rowCount: 7 })
    await expect(cleanupConversations()).resolves.toEqual({ conversations: 7 })
    expect(del).toHaveBeenCalledTimes(1)
    expect(del).toHaveBeenCalledWith(conversations)
    const { sql, params } = whereSql()
    expect(sql).toBe(
      '("conversations"."expires_at" < $1 or "conversations"."deleted_at" is not null)',
    )
    expect(params).toEqual([NOW.toISOString()])
    expect(logger.info).toHaveBeenCalledWith(
      { conversations: 7 },
      'Cleaned up expired/deleted conversations',
    )
  })

  it('counts zero when the driver reports no row count', async () => {
    where.mockResolvedValueOnce({ rowCount: null })
    await expect(cleanupConversations()).resolves.toEqual({ conversations: 0 })
  })

  it('lets a failed delete throw so the cron route reports it', async () => {
    where.mockRejectedValueOnce(new Error('db down'))
    await expect(cleanupConversations()).rejects.toThrow('db down')
    expect(logger.info).not.toHaveBeenCalled()
  })
})
