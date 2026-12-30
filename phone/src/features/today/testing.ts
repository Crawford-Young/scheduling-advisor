import type { WeekState } from '@/data/week-state'
import type { Habit, Habits, ScheduleEvent } from '@/pure/types'

export type ReadyWeek = Extract<WeekState, { status: 'ready' }>

/** A Tuesday. */
export const TODAY = '2027-01-05'
const HALF_HOUR_MS = 30 * 60_000

/** An instant on a day in UTC, from "17:30". */
export function at(time: string, date = TODAY): string {
  return `${date}T${time}:00.000Z`
}

/** A half-hour event of a habit, titled with its id unless told otherwise. */
export function makeEvent(
  id: string,
  startAt: string,
  over: Partial<ScheduleEvent> = {},
): ScheduleEvent {
  return {
    id,
    title: id,
    startAt,
    localDate: startAt.slice(0, TODAY.length),
    endAt: new Date(Date.parse(startAt) + HALF_HOUR_MS).toISOString(),
    allDay: false,
    status: 'pending',
    fixed: false,
    tracked: true,
    seriesId: id,
    location: null,
    hasPlan: false,
    checkIn: null,
    color: null,
    colorHex: null,
    ...over,
  }
}

export function makeHabits(
  ...list: Pick<Habit, 'id' | 'weeklyTarget' | 'completedThisWeek'>[]
): Habits {
  return {
    timeZone: 'UTC',
    weekStart: '2027-01-03',
    weekEnd: '2027-01-09',
    habits: list.map((habit) => ({
      title: habit.id,
      pattern: 'Every day',
      nextStartAt: null,
      ...habit,
    })),
  }
}

/** A loaded week, read on Tuesday at 4:52 PM. */
export function makeWeek(over: Partial<ReadyWeek> = {}): ReadyWeek {
  return {
    status: 'ready',
    events: [],
    habits: null,
    habitsError: null,
    habitsLoadedAtMs: Date.parse(at('16:50')),
    habitsAreOlder: false,
    today: TODAY,
    nowMs: Date.parse(at('16:52')),
    timeZone: 'UTC',
    use24h: false,
    loadedAtMs: Date.parse(at('16:50')),
    stale: null,
    truncated: false,
    refreshing: false,
    refresh: jest.fn(),
    ...over,
  }
}
