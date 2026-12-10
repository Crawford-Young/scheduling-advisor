import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockLimit = vi.hoisted(() => vi.fn())
const mockOrderBy = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn())
const mockLeftJoin = vi.hoisted(() => vi.fn())
const mockInnerJoin = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())

vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    title: 'events.title',
    startAt: 'events.startAt',
    endAt: 'events.endAt',
    allDay: 'events.allDay',
    status: 'events.status',
    remindMinutesBefore: 'events.remindMinutesBefore',
  },
  calendarPrefs: {
    userId: 'calendarPrefs.userId',
    remindersEnabled: 'calendarPrefs.remindersEnabled',
  },
  checkIns: { id: 'checkIns.id', eventId: 'checkIns.eventId' },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gt: vi.fn((col: unknown, val: unknown) => ({ op: 'gt', col, val })),
  lte: vi.fn((col: unknown, val: unknown) => ({ op: 'lte', col, val })),
  isNull: vi.fn((col: unknown) => ({ op: 'isNull', col })),
  isNotNull: vi.fn((col: unknown) => ({ op: 'isNotNull', col })),
  asc: vi.fn((col: unknown) => ({ op: 'asc', col })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: strings.join('?'),
    values,
  })),
}))

import { auth } from '@/auth'
import { getDueReminders, MAX_DUE_REMINDERS } from './reminders'

const NOW = new Date('2026-12-10T09:55:00.000Z')
const MS_PER_MINUTE = 60_000

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'event-1',
    title: 'Strength',
    startAt: new Date('2026-12-10T10:00:00.000Z'),
    endAt: new Date('2026-12-10T11:00:00.000Z'),
    allDay: false,
    status: 'pending',
    remindMinutesBefore: 10,
    ...overrides,
  }
}

function whereConditions(): readonly unknown[] {
  const where = mockWhere.mock.calls[0]?.[0] as { readonly args: readonly unknown[] }
  return where.args
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(auth).mockResolvedValue({ user: { id: 'user-1' } } as never)
  mockSelect.mockReturnValue({ from: mockFrom })
  mockFrom.mockReturnValue({ innerJoin: mockInnerJoin })
  mockInnerJoin.mockReturnValue({ leftJoin: mockLeftJoin })
  mockLeftJoin.mockReturnValue({ where: mockWhere })
  mockWhere.mockReturnValue({ orderBy: mockOrderBy })
  mockOrderBy.mockReturnValue({ limit: mockLimit })
  mockLimit.mockResolvedValue([row()])
})

describe('getDueReminders', () => {
  it('returns nothing without a signed-in user, and never reads', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    await expect(getDueReminders(NOW)).resolves.toEqual([])
    expect(mockSelect).not.toHaveBeenCalled()
  })

  it('returns a due reminder field by field', async () => {
    mockLimit.mockResolvedValueOnce([{ ...row(), userId: 'user-1', details: [] }])
    await expect(getDueReminders(NOW)).resolves.toEqual([
      {
        id: 'event-1',
        title: 'Strength',
        startAt: '2026-12-10T10:00:00.000Z',
        endAt: '2026-12-10T11:00:00.000Z',
      },
    ])
  })

  it('keys every read by the session user, never another', async () => {
    await getDueReminders(NOW)
    expect(whereConditions()).toContainEqual({ op: 'eq', col: 'events.userId', val: 'user-1' })
    expect(mockInnerJoin).toHaveBeenCalledWith(expect.anything(), {
      op: 'eq',
      col: 'calendarPrefs.userId',
      val: 'events.userId',
    })
  })

  it('requires the Reminders switch on', async () => {
    await getDueReminders(NOW)
    expect(whereConditions()).toContainEqual({
      op: 'eq',
      col: 'calendarPrefs.remindersEnabled',
      val: true,
    })
  })

  it('excludes completed events in SQL', async () => {
    await getDueReminders(NOW)
    expect(whereConditions()).toContainEqual({ op: 'eq', col: 'events.status', val: 'pending' })
  })

  it('excludes all-day events in SQL', async () => {
    await getDueReminders(NOW)
    expect(whereConditions()).toContainEqual({ op: 'eq', col: 'events.allDay', val: false })
  })

  it('excludes events with no start or no lead time in SQL', async () => {
    await getDueReminders(NOW)
    expect(whereConditions()).toContainEqual({ op: 'isNotNull', col: 'events.startAt' })
    expect(whereConditions()).toContainEqual({
      op: 'isNotNull',
      col: 'events.remindMinutesBefore',
    })
  })

  it('excludes ended events and ones too far ahead in SQL', async () => {
    await getDueReminders(NOW)
    expect(whereConditions()).toContainEqual({ op: 'gt', col: 'events.endAt', val: NOW })
    expect(whereConditions()).toContainEqual({
      op: 'lte',
      col: 'events.startAt',
      val: new Date(NOW.getTime() + 60 * MS_PER_MINUTE),
    })
  })

  it('applies each row’s own lead window in SQL, before the limit', async () => {
    await getDueReminders(NOW)
    expect(whereConditions()).toContainEqual({
      op: 'lte',
      col: {
        op: 'sql',
        text: "? - ? * interval '1 minute'",
        values: ['events.startAt', 'events.remindMinutesBefore'],
      },
      val: NOW,
    })
  })

  it('excludes events already checked in (done or skipped)', async () => {
    await getDueReminders(NOW)
    expect(mockLeftJoin).toHaveBeenCalledWith(expect.anything(), {
      op: 'eq',
      col: 'checkIns.eventId',
      val: 'events.id',
    })
    expect(whereConditions()).toContainEqual({ op: 'isNull', col: 'checkIns.id' })
  })

  it('orders by start and caps the list', async () => {
    await getDueReminders(NOW)
    expect(mockOrderBy).toHaveBeenCalledWith({ op: 'asc', col: 'events.startAt' })
    expect(mockLimit).toHaveBeenCalledWith(MAX_DUE_REMINDERS)
  })

  it('drops a row whose own lead window has not opened yet', async () => {
    // Inside the 60-minute SQL horizon, but its 10-minute window opens at 9:50.
    mockLimit.mockResolvedValueOnce([row()])
    await expect(getDueReminders(new Date('2026-12-10T09:49:00.000Z'))).resolves.toEqual([])
  })

  it('drops every row the pure check refuses', async () => {
    mockLimit.mockResolvedValueOnce([
      row({ id: 'a', allDay: true }),
      row({ id: 'b', startAt: null }),
      row({ id: 'c', remindMinutesBefore: null }),
      row({ id: 'd', status: 'completed' }),
      row({ id: 'e', endAt: null }),
      row({ id: 'f' }),
    ])
    const due = await getDueReminders(NOW)
    expect(due.map((r) => r.id)).toEqual(['f'])
  })

  it('defaults now to the current time', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(NOW)
    try {
      await getDueReminders()
      expect(whereConditions()).toContainEqual({ op: 'gt', col: 'events.endAt', val: NOW })
    } finally {
      vi.useRealTimers()
    }
  })
})
