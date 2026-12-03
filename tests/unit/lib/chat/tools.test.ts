import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { z } from 'zod'

// getWeekSchedule reads events for a week via a userId-scoped db select; the
// rest of the read/mutation surface delegates to auth-scoped queries/actions.
const mockOrderBy = vi.hoisted(() => vi.fn())
const mockWhere = vi.hoisted(() => vi.fn().mockReturnValue({ orderBy: mockOrderBy }))
const mockFrom = vi.hoisted(() => vi.fn().mockReturnValue({ where: mockWhere }))
const mockSelect = vi.hoisted(() => vi.fn().mockReturnValue({ from: mockFrom }))

vi.mock('@/db', () => ({ db: { select: mockSelect } }))
vi.mock('@/db/schema', () => ({
  events: { userId: 'events.userId', startAt: 'events.startAt' },
}))
vi.mock('drizzle-orm', () => ({
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gte: vi.fn((col: unknown, val: unknown) => ({ op: 'gte', col, val })),
  lt: vi.fn((col: unknown, val: unknown) => ({ op: 'lt', col, val })),
  asc: vi.fn((col: unknown) => ({ op: 'asc', col })),
}))
vi.mock('@/server/queries/series', () => ({ getSeriesForUser: vi.fn() }))
vi.mock('@/server/queries/events', () => ({ getUserEvents: vi.fn() }))
vi.mock('@/server/actions/events', () => ({
  createEvent: vi.fn(),
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))
vi.mock('@/server/actions/chat-mutations', () => ({ createEvents: vi.fn() }))

import { getSeriesForUser } from '@/server/queries/series'
import { getUserEvents } from '@/server/queries/events'
import { createEvent, updateEvent, deleteEvent } from '@/server/actions/events'
import { createEvents } from '@/server/actions/chat-mutations'
import { buildChatTools, pickTools, CHAT_TOOL_NAMES, type ChatToolSet } from '@/lib/chat/tools'

type ToolExecute = (params: unknown, options: unknown) => Promise<unknown>

function execute(all: ChatToolSet, name: keyof ChatToolSet, params: unknown): Promise<unknown> {
  return (all[name].execute as ToolExecute)(params, {})
}

const KILLED_TOOLS = [
  'getUserTasks',
  'getUserCheckIns',
  'showTaskCard',
  'showHabitCard',
  'showGoalCard',
  'showReflectionCard',
  'markItemComplete',
  'markItemSkipped',
  'rescheduleItem',
  'createHabit',
  'createGoal',
  'createTask',
  'updateItem',
  'createCalendarEvent',
  'getCalendarEvents',
  // Retired with activities (habits slice 2); Cy creates habits via proposeEvent.
  'getActivities',
  'createActivity',
] as const

describe('buildChatTools (habits model)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('exposes exactly the 11 tools, getHabits included and no habit create tool', () => {
    expect(Object.keys(buildChatTools('u1')).sort()).toEqual([...CHAT_TOOL_NAMES].sort())
    expect(CHAT_TOOL_NAMES).toHaveLength(11)
    expect(CHAT_TOOL_NAMES).toContain('getHabits')
  })

  it('no longer exposes any killed task/habit/goal/check-in tool', () => {
    const all = buildChatTools('u1')
    for (const killed of KILLED_TOOLS) {
      expect(all).not.toHaveProperty(killed)
      expect(CHAT_TOOL_NAMES as readonly string[]).not.toContain(killed)
    }
  })

  it('pickTools returns only the requested subset', () => {
    const all = buildChatTools('u1')
    const subset = pickTools(all, ['proposeAction', 'createEvent', 'createEvents'])
    expect(Object.keys(subset).sort()).toEqual(['createEvent', 'createEvents', 'proposeAction'])
  })

  it.each([
    'showWeekCalendar',
    'showScheduleSuggestion',
    'showLifeBalance',
    'proposeAction',
  ] as const)('%s echoes its props', async (name) => {
    const all = buildChatTools('u1')
    const props = { any: 'value' }
    await expect(execute(all, name, props)).resolves.toEqual(props)
  })

  it('proposeAction echoes an event-entity proposal', async () => {
    const all = buildChatTools('u1')
    const props = { action: 'Delete Gym', entityType: 'event', entityId: 'e1' }
    await expect(execute(all, 'proposeAction', props)).resolves.toEqual(props)
  })

  it("proposeAction's entity type no longer admits 'activity'", () => {
    const schema = buildChatTools('u1').proposeAction.inputSchema as z.ZodTypeAny
    expect(schema.safeParse({ action: 'x', entityType: 'activity' }).success).toBe(false)
    expect(schema.safeParse({ action: 'x', entityType: 'event' }).success).toBe(true)
  })

  it('getWeekSchedule returns the week-scoped events', async () => {
    mockOrderBy.mockResolvedValueOnce([{ id: 'e1', title: 'Gym' }])
    const all = buildChatTools('u1')
    const result = (await execute(all, 'getWeekSchedule', { weekStart: '2026-06-03' })) as {
      events: unknown
    }
    expect(mockSelect).toHaveBeenCalled()
    expect(result).toEqual({ weekStart: expect.any(String), events: [{ id: 'e1', title: 'Gym' }] })
  })

  it('getHabits lists tracked series and standalone events with pattern and this-week fit', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 5, 3, 12)) // Wednesday, local
    vi.mocked(getSeriesForUser).mockResolvedValueOnce([
      {
        id: 's1',
        title: 'Run',
        tracked: true,
        weeklyTarget: 3,
        freq: 'weekly',
        weekdays: [1, 3, 5],
        dayOfMonth: null,
        nthOrdinal: null,
        nthWeekday: null,
        month: null,
        startMinutes: 420,
        durationMin: 30,
        until: null,
      },
      { id: 's2', title: 'Team sync', tracked: false },
    ] as never)
    vi.mocked(getUserEvents).mockResolvedValueOnce([
      {
        id: 'o1',
        title: 'Run',
        seriesId: 's1',
        tracked: true,
        status: 'completed',
        startAt: new Date(2026, 5, 1, 7),
      },
      {
        id: 'o2',
        title: 'Run',
        seriesId: 's1',
        tracked: true,
        status: 'pending',
        startAt: new Date(2026, 5, 5, 7),
      },
      {
        id: 'e1',
        title: 'Hike',
        seriesId: null,
        tracked: true,
        weeklyTarget: 1,
        status: 'pending',
        startAt: new Date(2026, 5, 6, 9),
      },
    ] as never)

    const result = await execute(buildChatTools('u1'), 'getHabits', {})

    expect(getSeriesForUser).toHaveBeenCalledWith('u1')
    expect(result).toEqual([
      {
        kind: 'event',
        id: 'e1',
        title: 'Hike',
        pattern: `one-off ${new Date(2026, 5, 6, 9).toISOString()}`,
        weeklyTarget: 1,
        completedThisWeek: 0,
        nextEventAt: new Date(2026, 5, 6, 9).toISOString(),
      },
      {
        kind: 'series',
        id: 's1',
        title: 'Run',
        pattern: 'Mon/Wed/Fri · 7:00 · 30m',
        weeklyTarget: 3,
        completedThisWeek: 1,
        nextEventAt: new Date(2026, 5, 5, 7).toISOString(),
      },
    ])
    vi.useRealTimers()
  })

  it('getHabits labels an unscheduled standalone habit and reports no next event', async () => {
    vi.mocked(getSeriesForUser).mockResolvedValueOnce([])
    vi.mocked(getUserEvents).mockResolvedValueOnce([
      {
        id: 'e1',
        title: 'Read',
        seriesId: null,
        tracked: true,
        weeklyTarget: null,
        status: 'pending',
        startAt: null,
      },
    ] as never)

    await expect(execute(buildChatTools('u1'), 'getHabits', {})).resolves.toEqual([
      {
        kind: 'event',
        id: 'e1',
        title: 'Read',
        pattern: 'one-off, unscheduled',
        weeklyTarget: null,
        completedThisWeek: 0,
        nextEventAt: null,
      },
    ])
  })

  it('createEvent delegates to the events action', async () => {
    vi.mocked(createEvent).mockResolvedValueOnce({ data: { id: 'e1' } } as never)
    const all = buildChatTools('u1')
    const params = { title: 'Lunch', startAt: '2026-06-03T12:00:00.000Z' }
    await expect(execute(all, 'createEvent', params)).resolves.toEqual({ data: { id: 'e1' } })
    expect(createEvent).toHaveBeenCalledWith(params)
  })

  it('createEvents delegates to the bulk chat-mutation (N independent rows)', async () => {
    vi.mocked(createEvents).mockResolvedValueOnce({ data: [{ id: 'e1' }, { id: 'e2' }] } as never)
    const all = buildChatTools('u1')
    const params = { events: [{ title: 'A' }, { title: 'B' }] }
    await expect(execute(all, 'createEvents', params)).resolves.toEqual({
      data: [{ id: 'e1' }, { id: 'e2' }],
    })
    expect(createEvents).toHaveBeenCalledWith(params)
  })

  it('updateEvent delegates to the events action', async () => {
    vi.mocked(updateEvent).mockResolvedValueOnce({ data: { id: 'e1' } } as never)
    const all = buildChatTools('u1')
    const params = { id: 'e1', title: 'Renamed' }
    await expect(execute(all, 'updateEvent', params)).resolves.toEqual({ data: { id: 'e1' } })
    expect(updateEvent).toHaveBeenCalledWith(params)
  })

  it('deleteEvent delegates to the events action', async () => {
    vi.mocked(deleteEvent).mockResolvedValueOnce({ data: { success: true } } as never)
    const all = buildChatTools('u1')
    const params = { id: 'e1' }
    await expect(execute(all, 'deleteEvent', params)).resolves.toEqual({ data: { success: true } })
    expect(deleteEvent).toHaveBeenCalledWith(params)
  })

  it('proposeEvent echoes its props (render-only)', async () => {
    const all = buildChatTools('u1')
    const props = { title: 'Standup', date: '2026-01-01', start: '09:00', end: '09:15' }
    await expect(execute(all, 'proposeEvent', props)).resolves.toEqual(props)
  })

  describe('proposeEvent schema', () => {
    const schema = buildChatTools('u1').proposeEvent.inputSchema as z.ZodTypeAny
    const valid = { title: 'Standup', date: '2026-01-01', start: '09:00', end: '09:15' }

    it('accepts a valid event with optional description omitted', () => {
      expect(schema.safeParse(valid).success).toBe(true)
    })

    it('accepts a valid event with description', () => {
      expect(schema.safeParse({ ...valid, description: 'Daily sync' }).success).toBe(true)
    })

    it('rejects an empty title', () => {
      expect(schema.safeParse({ ...valid, title: '' }).success).toBe(false)
    })

    it('rejects a malformed date', () => {
      expect(schema.safeParse({ ...valid, date: '2026/01/01' }).success).toBe(false)
    })

    it('rejects a malformed start time', () => {
      expect(schema.safeParse({ ...valid, start: '9:00' }).success).toBe(false)
    })

    it('rejects a malformed end time', () => {
      expect(schema.safeParse({ ...valid, end: '9:15' }).success).toBe(false)
    })

    it('rejects end equal to start', () => {
      expect(schema.safeParse({ ...valid, start: '09:00', end: '09:00' }).success).toBe(false)
    })

    it('rejects end before start', () => {
      expect(schema.safeParse({ ...valid, start: '10:00', end: '09:00' }).success).toBe(false)
    })

    it('accepts a weekly recurrence with weekday tokens and a week count', () => {
      expect(
        schema.safeParse({
          ...valid,
          recurrence: 'weekly',
          recurrenceDays: ['Mon', 'Fri'],
          recurrenceCount: 8,
        }).success,
      ).toBe(true)
    })

    it('accepts a daily recurrence with a count', () => {
      expect(schema.safeParse({ ...valid, recurrence: 'daily', recurrenceCount: 4 }).success).toBe(
        true,
      )
    })

    it('accepts a monthly recurrence with a count', () => {
      expect(
        schema.safeParse({ ...valid, recurrence: 'monthly', recurrenceCount: 6 }).success,
      ).toBe(true)
    })

    it('rejects a recurrenceCount below the minimum of 2', () => {
      expect(schema.safeParse({ ...valid, recurrence: 'daily', recurrenceCount: 1 }).success).toBe(
        false,
      )
    })

    it('rejects a recurrenceCount above the maximum of 52', () => {
      expect(
        schema.safeParse({ ...valid, recurrence: 'weekly', recurrenceCount: 53 }).success,
      ).toBe(false)
    })

    it('rejects an unknown recurrence frequency', () => {
      expect(schema.safeParse({ ...valid, recurrence: 'yearly' }).success).toBe(false)
    })

    it('rejects a bad weekday token', () => {
      expect(
        schema.safeParse({ ...valid, recurrence: 'weekly', recurrenceDays: ['Mon', 'Funday'] })
          .success,
      ).toBe(false)
    })
  })
})
