import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  deleteEventsSchema,
  editEventsSchema,
  MAX_BULK_EVENT_IDS,
  moveEventsSchema,
} from './event-bulk'

// #177: every bulk write is one statement (moveEventRows, one DELETE, one
// UPDATE), so the cap is about the request, not about per-row round trips. A
// selection far past a busy week still fits; the Postgres bind limit (65,535)
// is never near: a move binds three values.
const POSTGRES_BIND_LIMIT = 65_535
const BINDS_PER_MOVE = 3
const BUSY_WEEK_SELECTION = 200

function ids(count: number): string[] {
  return Array.from({ length: count }, () => randomUUID())
}

function moves(count: number): { id: string; startAt: string; endAt: string }[] {
  return ids(count).map((id) => ({
    id,
    startAt: '2026-01-06T09:00:00.000Z',
    endAt: '2026-01-06T10:00:00.000Z',
  }))
}

describe('MAX_BULK_EVENT_IDS', () => {
  it('fits a selection far past a busy week, and stays far under the bind limit', () => {
    expect(MAX_BULK_EVENT_IDS).toBeGreaterThanOrEqual(BUSY_WEEK_SELECTION)
    expect(MAX_BULK_EVENT_IDS * BINDS_PER_MOVE).toBeLessThan(POSTGRES_BIND_LIMIT / 10)
  })
})

describe.each([
  ['moveEventsSchema', (n: number) => moveEventsSchema.safeParse({ moves: moves(n) })],
  ['deleteEventsSchema', (n: number) => deleteEventsSchema.safeParse({ ids: ids(n) })],
  [
    'editEventsSchema',
    (n: number) => editEventsSchema.safeParse({ ids: ids(n), patch: { color: 'blue' } }),
  ],
])('%s size', (_name, parse) => {
  it('accepts more than 50 events (#177)', () => {
    expect(parse(51).success).toBe(true)
  })

  it('accepts exactly the cap and refuses one more', () => {
    expect(parse(MAX_BULK_EVENT_IDS).success).toBe(true)
    expect(parse(MAX_BULK_EVENT_IDS + 1).success).toBe(false)
  })

  it('refuses an empty list', () => {
    expect(parse(0).success).toBe(false)
  })
})
