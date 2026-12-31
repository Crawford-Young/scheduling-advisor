import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The sweep a page read starts passes no rate limiter, so it notes activity for
// the reminder sender itself: before it writes, and only when it adds occurrences.

const m = vi.hoisted(() => ({ rows: vi.fn(), write: vi.fn() }))

vi.mock('@/db', () => ({ db: { select: () => ({ from: () => ({ where: m.rows }) }) } }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn() } }))
vi.mock('@/server/guarded-generation', () => ({ writeGuardedGenerations: m.write }))
// It builds a query of its own, which would take one of the reads below.
vi.mock('@/server/check-in-kept', () => ({ hasCheckIn: () => 'hasCheckIn' }))
vi.mock('@/server/google-import/skip-slots', () => ({
  importedAllDaySpans: async () => new Map(),
  importedFixedRows: vi.fn(async () => []),
  importedSkipSlots: async () => new Map(),
  keptInstanceStarts: async () => new Map(),
}))

import { generateEvents } from '@/server/generation'

const NOW = new Date('2026-12-22T09:00:00.000Z')
const DAILY = {
  id: 'series-1',
  userId: 'user-1',
  title: 'Gym',
  details: [],
  freq: 'daily',
  weekdays: [],
  startMinutes: 600,
  durationMin: 60,
  timeZone: 'UTC',
  until: null,
  generatedThrough: null,
  importFrom: null,
  importSkips: null,
  dayVariants: [],
  slots: [],
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
}

/** The sweep's three reads: the person's series, then those series' rows in the window and sharing choices. */
function sweepReads(series: readonly object[]): void {
  m.rows.mockResolvedValueOnce(series).mockResolvedValueOnce([]).mockResolvedValueOnce([])
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.useFakeTimers({ now: NOW })
  m.write.mockImplementation(async (writes: readonly unknown[]) =>
    writes.map(() => ({ claimed: true, failed: false, inserted: 1 })),
  )
})

afterEach(() => {
  vi.useRealTimers()
})

describe('generateEvents beforeInsert', () => {
  it('runs once, before the write, when occurrences are due', async () => {
    const beforeInsert = vi.fn(() => Promise.resolve())
    sweepReads([DAILY, { ...DAILY, id: 'series-2' }])
    await generateEvents('user-1', beforeInsert)
    expect(m.write.mock.calls[0]?.[0]).toHaveLength(2)
    expect(beforeInsert).toHaveBeenCalledTimes(1)
    expect(beforeInsert.mock.invocationCallOrder[0]).toBeLessThan(
      m.write.mock.invocationCallOrder[0]!,
    )
  })

  it('does not run when only a mark moves on', async () => {
    const beforeInsert = vi.fn(() => Promise.resolve())
    sweepReads([{ ...DAILY, until: new Date('2026-06-01T00:00:00.000Z') }])
    await generateEvents('user-1', beforeInsert)
    expect(m.write.mock.calls[0]?.[0]).toHaveLength(1)
    expect(beforeInsert).not.toHaveBeenCalled()
  })
})
