import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// A recording drizzle stand-in. Each read resolves to the next queued rows and
// keeps its predicate, so the owner binding can be asserted. An update applies
// its predicate to a small in-memory entries table, so a test reads which
// entries actually moved.
interface Entry {
  id: string
  userId: string
  checkInId: string
  occurredAt: Date
  localDate: string
}
const m = vi.hoisted(() => ({
  reads: [] as { columns: unknown; table: unknown; where: unknown }[],
  rows: [] as unknown[][],
  entries: [] as Entry[],
  updates: [] as { set: unknown; where: unknown }[],
  fail: false,
}))

vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: vi.fn() }))
vi.mock('@/db', () => {
  type Predicate = { and: Predicate[] } | { eq: [string, unknown] } | { in: [string, unknown[]] }
  const same = (a: unknown, b: unknown): boolean =>
    a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b
  const holds = (row: Record<string, unknown>, p: Predicate): boolean => {
    if ('and' in p) return p.and.every((q) => holds(row, q))
    const [col, val] = 'eq' in p ? p.eq : p.in
    const key = col.split('.')[1]!
    return 'eq' in p ? same(row[key], val) : (val as unknown[]).includes(row[key])
  }
  return {
    db: {
      select: (columns: unknown) => ({
        from: (table: unknown) => ({
          where: (where: unknown) => {
            m.reads.push({ columns, table, where })
            return m.fail
              ? Promise.reject(new Error('boom'))
              : Promise.resolve(m.rows.shift() ?? [])
          },
        }),
      }),
      update: () => ({
        set: (set: Record<string, unknown>) => ({
          where: (where: Predicate) => {
            m.updates.push({ set, where })
            for (const entry of m.entries) {
              if (holds(entry as unknown as Record<string, unknown>, where))
                Object.assign(entry, set)
            }
            return Promise.resolve()
          },
        }),
      }),
    },
  }
})
vi.mock('@/db/schema', () => {
  const table = (name: string, cols: string[]): Record<string, unknown> => ({
    name,
    ...Object.fromEntries(cols.map((c) => [c, `${name}.${c}`])),
  })
  return {
    checkIns: table('checkIns', ['id', 'userId', 'eventId', 'occurredAt']),
    measureEntries: table('measureEntries', ['userId', 'checkInId', 'occurredAt']),
  }
})
vi.mock('drizzle-orm', () => ({
  and: (...args: unknown[]) => ({ and: args }),
  eq: (col: unknown, val: unknown) => ({ eq: [col, val] }),
  inArray: (col: unknown, vals: unknown) => ({ in: [col, vals] }),
}))

import { logger } from '@/lib/logger'
import { revalidatePath } from 'next/cache'
import { checkIns } from '@/db/schema'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { readCheckInTimes, restampCheckInEntries } from './check-in-entry-days'

const USER = 'user-1'
const EVENT_A = 'event-a'
const EVENT_B = 'event-b'
const NOW = new Date('2027-02-18T10:00:00Z')
const WAS = new Date('2027-02-16T17:00:00Z')
// Mon Feb 15 2027, 06:30 UTC: still Sunday Feb 14 in Los Angeles.
const MOVED_TO = new Date('2027-02-15T06:30:00Z')
// The owner moved this one by hand on the goal page: saveMeasureEntryChanges restamped it.
const HAND_EDITED = new Date('2027-02-13T12:00:00Z')

function entry(id: string, occurredAt: Date, checkInId = 'check-in-1'): Entry {
  return {
    id,
    userId: USER,
    checkInId,
    occurredAt,
    localDate: occurredAt.toISOString().slice(0, 10),
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  m.reads = []
  m.rows = []
  m.entries = []
  m.updates = []
  m.fail = false
  vi.mocked(getViewerTimeZone).mockResolvedValue('America/Los_Angeles')
})

describe('readCheckInTimes (#249)', () => {
  it('reads the caller’s check-ins on the events and their times, owner-bound', async () => {
    m.rows = [[{ id: 'check-in-1', occurredAt: WAS }]]
    expect(await readCheckInTimes(USER, [EVENT_A, EVENT_B])).toEqual([
      { id: 'check-in-1', occurredAt: WAS },
    ])
    expect(m.reads).toEqual([
      {
        columns: { id: 'checkIns.id', occurredAt: 'checkIns.occurredAt' },
        table: checkIns,
        where: {
          and: [
            { eq: ['checkIns.userId', USER] },
            { in: ['checkIns.eventId', [EVENT_A, EVENT_B]] },
          ],
        },
      },
    ])
  })

  it('reads nothing for no events', async () => {
    expect(await readCheckInTimes(USER, [])).toEqual([])
    expect(m.reads).toEqual([])
  })

  it('logs a failed read and answers none instead of throwing, so nothing moves', async () => {
    m.fail = true
    expect(await readCheckInTimes(USER, [EVENT_A])).toEqual([])
    expect(logger.error).toHaveBeenCalledTimes(1)
  })
})

describe('restampCheckInEntries (#249)', () => {
  it('does nothing without a check-in saved before', async () => {
    await restampCheckInEntries(USER, [], NOW)
    expect(m.reads).toEqual([])
    expect(getViewerTimeZone).not.toHaveBeenCalled()
  })

  it('writes nothing when the check-in kept its time', async () => {
    m.entries = [entry('e1', WAS)]
    m.rows = [[{ id: 'check-in-1', occurredAt: new Date(WAS) }]]
    await restampCheckInEntries(USER, [{ id: 'check-in-1', occurredAt: WAS }], NOW)
    expect(m.reads).toEqual([
      {
        columns: { id: 'checkIns.id', occurredAt: 'checkIns.occurredAt' },
        table: checkIns,
        where: {
          and: [{ eq: ['checkIns.userId', USER] }, { in: ['checkIns.id', ['check-in-1']] }],
        },
      },
    ])
    expect(m.updates).toEqual([])
    expect(getViewerTimeZone).not.toHaveBeenCalled()
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('takes the new day in the zone its caller reads, when it hands one', async () => {
    m.entries = [entry('e1', WAS)]
    m.rows = [[{ id: 'check-in-1', occurredAt: MOVED_TO }]]
    const readZone = vi.fn(async () => 'UTC')
    await restampCheckInEntries(USER, [{ id: 'check-in-1', occurredAt: WAS }], NOW, readZone)
    expect(m.entries).toMatchObject([
      { occurredAt: MOVED_TO, localDate: MOVED_TO.toISOString().slice(0, 10) },
    ])
    expect(readZone).toHaveBeenCalledOnce()
    expect(getViewerTimeZone).not.toHaveBeenCalled()
  })

  it('moves values still on the session’s old time to its new day, in the viewer’s zone', async () => {
    m.entries = [entry('e1', WAS), entry('other', WAS, 'check-in-2')]
    m.rows = [[{ id: 'check-in-1', occurredAt: MOVED_TO }]]
    await restampCheckInEntries(USER, [{ id: 'check-in-1', occurredAt: WAS }], NOW)
    expect(m.updates).toEqual([
      {
        set: { localDate: '2027-02-14', occurredAt: MOVED_TO, updatedAt: NOW },
        where: {
          and: [
            { eq: ['measureEntries.checkInId', 'check-in-1'] },
            { eq: ['measureEntries.userId', USER] },
            { eq: ['measureEntries.occurredAt', WAS] },
          ],
        },
      },
    ])
    expect(m.entries[0]).toMatchObject({ occurredAt: MOVED_TO, localDate: '2027-02-14' })
    expect(m.entries[1]).toMatchObject({ occurredAt: WAS })
    expect(revalidatePath).toHaveBeenCalledWith('/goals', 'layout')
  })

  it('keeps a value whose day the owner edited by hand when the session moves', async () => {
    m.entries = [entry('kept', HAND_EDITED), entry('follows', WAS)]
    m.rows = [[{ id: 'check-in-1', occurredAt: MOVED_TO }]]
    await restampCheckInEntries(USER, [{ id: 'check-in-1', occurredAt: WAS }], NOW)
    expect(m.entries).toEqual([
      entry('kept', HAND_EDITED),
      expect.objectContaining({ id: 'follows', occurredAt: MOVED_TO }),
    ])
  })

  it('keeps the old day when the new one could not be logged (future or past the backfill)', async () => {
    m.rows = [
      [
        { id: 'future', occurredAt: new Date('2027-02-19T09:00:00Z') },
        { id: 'too-old', occurredAt: new Date('2025-01-01T09:00:00Z') },
        { id: 'kept', occurredAt: MOVED_TO },
      ],
    ]
    const before = ['future', 'too-old', 'kept'].map((id) => ({ id, occurredAt: WAS }))
    await restampCheckInEntries(USER, before, NOW)
    expect(m.updates.map((u) => JSON.stringify(u.where))).toEqual([
      expect.stringContaining('"kept"'),
    ])
  })

  it('writes and refreshes nothing when no moved session’s new day could be logged', async () => {
    m.rows = [[{ id: 'check-in-1', occurredAt: new Date('2027-02-19T09:00:00Z') }]]
    await restampCheckInEntries(USER, [{ id: 'check-in-1', occurredAt: WAS }], NOW)
    expect(m.updates).toEqual([])
    expect(revalidatePath).not.toHaveBeenCalled()
  })

  it('ignores a check-in the read no longer returns', async () => {
    m.rows = [[{ id: 'stranger', occurredAt: MOVED_TO }]]
    await restampCheckInEntries(USER, [{ id: 'check-in-1', occurredAt: WAS }], NOW)
    expect(m.updates).toEqual([])
  })

  it('logs a failed read instead of throwing: the check-in itself is already saved', async () => {
    m.fail = true
    await expect(
      restampCheckInEntries(USER, [{ id: 'check-in-1', occurredAt: WAS }], NOW),
    ).resolves.toBeUndefined()
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('logs a failed viewer zone read instead of throwing, and moves nothing', async () => {
    vi.mocked(getViewerTimeZone).mockRejectedValueOnce(new Error('zone'))
    m.entries = [entry('e1', WAS)]
    m.rows = [[{ id: 'check-in-1', occurredAt: MOVED_TO }]]
    await expect(
      restampCheckInEntries(USER, [{ id: 'check-in-1', occurredAt: WAS }], NOW),
    ).resolves.toBeUndefined()
    expect(m.updates).toEqual([])
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('is a plain server module, never a server action', () => {
    const source = readFileSync(join(__dirname, 'check-in-entry-days.ts'), 'utf8')
    expect(source).not.toMatch(/^\s*['"]use (server|client)['"]/m)
  })
})
