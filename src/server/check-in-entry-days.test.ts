import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// A recording drizzle stand-in: the read resolves to the queued check-ins,
// and every predicate (the join's included) is kept so the owner binding can
// be asserted.
const m = vi.hoisted(() => ({
  moved: [] as unknown[],
  read: { columns: undefined as unknown, where: undefined as unknown, joins: [] as unknown[] },
  updates: [] as { set: unknown; where: unknown }[],
  fail: false,
}))

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({
  db: {
    selectDistinct: (columns: unknown) => ({
      from: () => {
        m.read.columns = columns
        const builder = {
          innerJoin: (_table: unknown, on: unknown) => (m.read.joins.push(on), builder),
          where: (where: unknown) => {
            m.read.where = where
            return m.fail ? Promise.reject(new Error('boom')) : Promise.resolve(m.moved)
          },
        }
        return builder
      },
    }),
    update: () => ({
      set: (set: unknown) => ({
        where: (where: unknown) => {
          m.updates.push({ set, where })
          return Promise.resolve()
        },
      }),
    }),
  },
}))
vi.mock('@/db/schema', () => {
  const table = (name: string, cols: string[]): Record<string, unknown> =>
    Object.fromEntries(cols.map((c) => [c, `${name}.${c}`]))
  return {
    checkIns: table('checkIns', ['id', 'userId', 'eventId', 'occurredAt']),
    measureEntries: table('measureEntries', ['userId', 'checkInId', 'occurredAt']),
  }
})
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  ne: (col: unknown, val: unknown) => ({ ne: [col, val] }),
  inArray: (col: unknown, vals: unknown) => ({ in: [col, vals] }),
}))

import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { restampCheckInEntries } from './check-in-entry-days'

const USER = 'user-1'
const EVENT_A = 'event-a'
const EVENT_B = 'event-b'
const NOW = new Date('2027-02-18T10:00:00Z')
// Mon Feb 15 2027, 06:30 UTC: still Sunday Feb 14 in Los Angeles.
const MOVED_TO = new Date('2027-02-15T06:30:00Z')

beforeEach(() => {
  vi.clearAllMocks()
  m.moved = []
  m.read = { columns: undefined, where: undefined, joins: [] }
  m.updates = []
  m.fail = false
})

describe('restampCheckInEntries (#249)', () => {
  it('reads only the caller’s check-ins whose values carry another time, owner-bound', async () => {
    await restampCheckInEntries(USER, [EVENT_A, EVENT_B], 'UTC', NOW)
    expect(m.read.where).toEqual({
      and: [{ eq: ['checkIns.userId', USER] }, { in: ['checkIns.eventId', [EVENT_A, EVENT_B]] }],
    })
    expect(m.read.joins).toEqual([
      {
        and: [
          { eq: ['measureEntries.checkInId', 'checkIns.id'] },
          { eq: ['measureEntries.userId', USER] },
          { ne: ['measureEntries.occurredAt', 'checkIns.occurredAt'] },
        ],
      },
    ])
    expect(m.updates).toEqual([])
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('moves each such check-in’s values to its new day in the viewer’s zone', async () => {
    m.moved = [{ id: 'check-in-1', occurredAt: MOVED_TO }]
    await restampCheckInEntries(USER, [EVENT_A], 'America/Los_Angeles', NOW)
    expect(m.updates).toEqual([
      {
        set: { localDate: '2027-02-14', occurredAt: MOVED_TO, updatedAt: NOW },
        where: {
          and: [
            { eq: ['measureEntries.checkInId', 'check-in-1'] },
            { eq: ['measureEntries.userId', USER] },
          ],
        },
      },
    ])
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
  })

  it('keeps the old day when the new one could not be logged (future or past the backfill)', async () => {
    m.moved = [
      { id: 'future', occurredAt: new Date('2027-02-19T09:00:00Z') },
      { id: 'too-old', occurredAt: new Date('2025-01-01T09:00:00Z') },
      { id: 'kept', occurredAt: MOVED_TO },
    ]
    await restampCheckInEntries(USER, [EVENT_A], 'UTC', NOW)
    expect(m.updates.map((u) => JSON.stringify(u.where))).toEqual([
      expect.stringContaining('"kept"'),
    ])
  })

  it('logs a failure instead of throwing: the check-in itself is already saved', async () => {
    m.fail = true
    await expect(restampCheckInEntries(USER, [EVENT_A], 'UTC', NOW)).resolves.toBeUndefined()
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('is a plain server module, never a server action', () => {
    const source = readFileSync(join(__dirname, 'check-in-entry-days.ts'), 'utf8')
    expect(source).not.toMatch(/^\s*['"]use (server|client)['"]/m)
  })
})
