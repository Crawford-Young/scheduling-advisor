import { describe, it, expect, vi, beforeEach } from 'vitest'

const mockSelectWhere = vi.hoisted(() => vi.fn().mockResolvedValue([]))
const mockSelectFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockSelectWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockSelectFrom }))

const mockDeleteReturning = vi.hoisted(() => vi.fn().mockResolvedValue([]))
const mockDeleteWhere = vi.hoisted(() =>
  vi.fn().mockReturnValue({ returning: mockDeleteReturning }),
)
const mockDelete = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockDeleteWhere }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-123' } }),
}))

vi.mock('@/db', () => ({ db: { select: mockSelect, delete: mockDelete } }))

vi.mock('@/db/schema', () => ({
  events: {
    userId: 'events.userId',
    tracked: 'events.tracked',
    fixed: 'events.fixed',
    status: 'events.status',
    endAt: 'events.endAt',
    id: 'events.id',
  },
  calendarPrefs: {
    userId: 'calendarPrefs.userId',
    ttlDays: 'calendarPrefs.ttlDays',
  },
  goals: { doneEventId: 'goals.doneEventId', archivedAt: 'goals.archivedAt', __table: 'goals' },
}))

vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  ne: vi.fn((col: unknown, val: unknown) => ({ op: 'ne', col, val })),
  lt: vi.fn((col: unknown, val: unknown) => ({ op: 'lt', col, val })),
  isNull: vi.fn((col: unknown) => ({ op: 'isNull', col })),
  isNotNull: vi.fn((col: unknown) => ({ op: 'isNotNull', col })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  })),
}))

vi.mock('@/lib/report-error', () => ({ reportError: vi.fn(), reportMessage: vi.fn() }))

import { deleteExpiredEvents, safeDeleteExpiredEvents } from '@/server/actions/event-ttl'
import { and, eq, ne, lt, isNull, isNotNull } from 'drizzle-orm'
import { reportError } from '@/lib/report-error'

describe('deleteExpiredEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSelectWhere.mockResolvedValue([])
    mockDeleteReturning.mockResolvedValue([])
  })

  it('returns Unauthorized when no session', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)

    const result = await deleteExpiredEvents()

    expect(result).toEqual({ error: 'Unauthorized' })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('no-ops with 0 deleted when no calendarPrefs row exists', async () => {
    mockSelectWhere.mockResolvedValueOnce([])

    const result = await deleteExpiredEvents()

    expect(result).toEqual({ data: { deleted: 0 } })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('no-ops with 0 deleted when ttlDays is null (TTL disabled)', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ ttlDays: null }])

    const result = await deleteExpiredEvents()

    expect(result).toEqual({ data: { deleted: 0 } })
    expect(mockDelete).not.toHaveBeenCalled()
  })

  it('computes the cutoff as now minus ttlDays days', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-07-01T00:00:00.000Z'))
    mockSelectWhere.mockResolvedValueOnce([{ ttlDays: 30 }])
    mockDeleteReturning.mockResolvedValueOnce([])

    await deleteExpiredEvents()

    const cutoffArg = vi.mocked(lt).mock.calls[0]![1] as Date
    expect(cutoffArg.toISOString()).toBe('2026-06-01T00:00:00.000Z')

    vi.useRealTimers()
  })

  // cybond-specs#39 slice 3: a milestone goal's done event (the race) is never
  // swept, or `done_event_id` (ON DELETE SET NULL) would silently unlink it.
  // #279: only an active goal's done event is exempt; an archived goal's is swept.
  it("exempts an active goal's done event: NOT EXISTS over goals.done_event_id in the delete's WHERE", async () => {
    mockSelectWhere.mockResolvedValueOnce([{ ttlDays: 14 }])
    mockDeleteReturning.mockResolvedValueOnce([])

    await deleteExpiredEvents()

    const exemption = {
      op: 'sql',
      text: 'NOT EXISTS (SELECT 1 FROM ? WHERE ? = ? AND ? IS NULL)',
      values: [
        { doneEventId: 'goals.doneEventId', archivedAt: 'goals.archivedAt', __table: 'goals' },
        'goals.doneEventId',
        'events.id',
        'goals.archivedAt',
      ],
    }
    const where = mockDeleteWhere.mock.calls[0]![0] as { op: string; args: unknown[] }
    expect(where.op).toBe('and')
    expect(where.args).toContainEqual(exemption)
    // Still the caller's own untracked, pending, ended events only.
    expect(where.args).toContainEqual({ op: 'eq', col: 'events.userId', val: 'user-123' })
  })

  it('composes the WHERE clause scoping to untracked (tracked = false), non-completed events', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ ttlDays: 14 }])
    mockDeleteReturning.mockResolvedValueOnce([])

    await deleteExpiredEvents()

    expect(vi.mocked(eq).mock.calls).toContainEqual(['events.userId', 'user-123'])
    expect(vi.mocked(eq).mock.calls).toContainEqual(['events.tracked', false])
    expect(vi.mocked(ne).mock.calls).toContainEqual(['events.status', 'completed'])
    expect(vi.mocked(isNotNull).mock.calls).toContainEqual(['events.endAt'])
    expect(vi.mocked(lt).mock.calls[0]![0]).toBe('events.endAt')
    expect(vi.mocked(and)).toHaveBeenCalled()
    expect(mockDeleteWhere).toHaveBeenCalled()
  })

  // Regression (habits slice 2): TTL used to key on `activityId IS NULL`, and
  // migration 0028 drops that column — re-keying on anything but `tracked`
  // would make every pending habit occurrence eligible for deletion.
  it('never makes a tracked (habit) event eligible: the only exemption predicate is tracked = false', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ ttlDays: 14 }])
    mockDeleteReturning.mockResolvedValueOnce([])

    await deleteExpiredEvents()

    const predicates = vi.mocked(and).mock.calls[0]!
    expect(predicates).toContainEqual({ op: 'eq', col: 'events.tracked', val: false })
    expect(vi.mocked(isNull)).not.toHaveBeenCalled()
    expect(vi.mocked(eq).mock.calls).not.toContainEqual(['events.tracked', true])
  })

  // A fixed event changes only on the person's own confirmation, so the sweep
  // never deletes one, however old, pending and untracked it is.
  it('never sweeps a fixed event: the WHERE requires fixed = false', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ ttlDays: 14 }])
    mockDeleteReturning.mockResolvedValueOnce([])

    await deleteExpiredEvents()

    const where = mockDeleteWhere.mock.calls[0]![0] as { op: string; args: unknown[] }
    expect(where.op).toBe('and')
    expect(where.args).toContainEqual({ op: 'eq', col: 'events.fixed', val: false })
    expect(vi.mocked(eq).mock.calls).not.toContainEqual(['events.fixed', true])
  })

  it('returns the deleted count from the query result', async () => {
    mockSelectWhere.mockResolvedValueOnce([{ ttlDays: 7 }])
    mockDeleteReturning.mockResolvedValueOnce([{ id: 'e1' }, { id: 'e2' }])

    const result = await deleteExpiredEvents()

    expect(result).toEqual({ data: { deleted: 2 } })
  })
})

describe('safeDeleteExpiredEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockSelectWhere.mockResolvedValue([])
    mockDeleteReturning.mockResolvedValue([])
  })

  it('resolves without throwing when deleteExpiredEvents succeeds', async () => {
    await expect(safeDeleteExpiredEvents()).resolves.toBeUndefined()
    expect(reportError).not.toHaveBeenCalled()
  })

  it('swallows thrown errors and reports them instead of throwing', async () => {
    const dbError = new Error('db unreachable')
    mockSelectWhere.mockRejectedValueOnce(dbError)

    await expect(safeDeleteExpiredEvents()).resolves.toBeUndefined()

    expect(reportError).toHaveBeenCalledWith(dbError)
  })
})
