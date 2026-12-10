import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'
import { describe, expect, it, vi } from 'vitest'
import { carriedOccurrenceValues } from '@/server/core/series'

vi.mock('@/db', () => ({ db: {} }))

const NOW = new Date('2026-12-10T12:00:00Z')
const TEN_MIN = 10

function render(value: unknown): { sql: string; params: unknown[] } {
  return new PgDialect().sqlToQuery(value as SQL)
}

describe('carriedOccurrenceValues (#490)', () => {
  it('carries only the fixed flag when the lead time is unchanged', () => {
    const values = carriedOccurrenceValues(NOW, { fixed: true })
    expect(values).toEqual({ updatedAt: NOW, fixed: true })
    expect(values).not.toHaveProperty('reminderSentAt')
  })

  it('clears the stamp only where the lead time differs from the new one', () => {
    const values = carriedOccurrenceValues(NOW, { lead: { value: TEN_MIN } })
    expect(values.remindMinutesBefore).toBe(TEN_MIN)
    const { sql, params } = render(values.reminderSentAt)
    expect(sql).toMatch(/is distinct from/i)
    expect(sql).toMatch(/then null else/i)
    expect(params).toEqual([TEN_MIN])
    expect(values).not.toHaveProperty('fixed')
  })

  it('compares against null when the reminder is turned off', () => {
    const values = carriedOccurrenceValues(NOW, { lead: { value: null } })
    expect(values.remindMinutesBefore).toBeNull()
    expect(render(values.reminderSentAt).params).toEqual([null])
  })
})
