import type { Habits, ScheduleEvent } from '@/pure/types'
import type { CalendarProps, CalendarRange } from './types'

/** A Tuesday. */
export const TODAY = '2027-01-05'
export const TOMORROW = '2027-01-06'

/** An instant on a day in UTC, from "17:30". */
export function at(time: string, date = TODAY): string {
  return `${date}T${time}:00.000Z`
}

/** An event titled with its id unless told otherwise. */
export function makeEvent(
  id: string,
  startAt: string,
  endAt: string | null,
  over: Partial<ScheduleEvent> = {},
): ScheduleEvent {
  return {
    id,
    title: id,
    startAt,
    localDate: startAt.slice(0, TODAY.length),
    endAt,
    allDay: false,
    status: 'pending',
    fixed: false,
    tracked: false,
    seriesId: null,
    location: null,
    hasPlan: false,
    checkIn: null,
    color: null,
    colorHex: null,
    ...over,
  }
}

export const HABITS: Habits = {
  timeZone: 'UTC',
  weekStart: '2027-01-03',
  weekEnd: '2027-01-09',
  habits: [
    {
      id: 'sketching',
      title: 'Sketching',
      pattern: 'Every day',
      weeklyTarget: 3,
      completedThisWeek: 1,
      nextStartAt: null,
    },
  ],
}

export function makeRange(over: Partial<CalendarRange> = {}): CalendarRange {
  return {
    status: 'ready',
    events: [],
    stale: null,
    loadedAtMs: Date.parse(at('16:50')),
    truncated: false,
    incomplete: false,
    partial: null,
    retry: jest.fn(),
    refreshing: false,
    refresh: jest.fn(),
    ...over,
  }
}

/** Tuesday at 4:52 PM. */
export function makeProps(over: Partial<CalendarProps> = {}): CalendarProps {
  return {
    view: 'day',
    onViewChange: jest.fn(),
    date: TODAY,
    onDateChange: jest.fn(),
    range: makeRange(),
    today: TODAY,
    nowMs: Date.parse(at('16:52')),
    timeZone: 'UTC',
    use24h: false,
    habits: null,
    olderHabits: null,
    onOpenEvent: jest.fn(),
    onAdd: jest.fn(),
    onPickDate: jest.fn(),
    onAddAt: jest.fn(),
    onDrop: jest.fn(),
    isLocked: false,
    sign: null,
    unsure: null,
    proposed: null,
    ...over,
  }
}
