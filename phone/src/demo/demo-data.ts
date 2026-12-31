/**
 * The made-up events of the demo: the same every day, around today in one zone. They span a
 * week before and after, so whichever weekday today is, its whole week is there.
 */
import type { CheckIn, EventDetail, Habit, Plan, Profile } from '@/pure/types'
import { addDays, todayIn } from '@/pure/days'
import { instantAt } from '@/pure/zone'

import { STRENGTH_PLAN, STRETCH_PLAN } from './demo-plans'

const SPAN_DAYS = 7
const DIGITS_IN_ID = 12
const MINUTE_MS = 60_000

export interface DemoEvent extends EventDetail {
  readonly startAt: string
}

export interface DemoHabit extends Pick<Habit, 'id' | 'title' | 'pattern' | 'weeklyTarget'> {
  /** The whole series is fixed, not only some of its sessions. */
  readonly fixed?: boolean
}

export interface DemoData {
  readonly profile: Profile
  readonly habits: readonly DemoHabit[]
  readonly events: readonly DemoEvent[]
}

/** A stable made-up id in the shape the schema asks for. */
const id = (group: number, n: number): string =>
  `00000000-0000-4000-800${group}-${String(n).padStart(DIGITS_IN_ID, '0')}`

interface SeriesTemplate extends DemoHabit {
  readonly from: readonly [number, number]
  readonly to: readonly [number, number]
  readonly everyDays: number
  readonly plan: Plan | null
  /** 0 for at the start, null for no reminder. */
  readonly remindMinutesBefore: number | null
}

const SERIES: readonly SeriesTemplate[] = [
  {
    id: id(1, 1),
    title: 'Morning stretch',
    pattern: 'Every day at 7:00 AM',
    weeklyTarget: 5,
    from: [7, 0],
    to: [7, 20],
    everyDays: 1,
    plan: STRETCH_PLAN,
    remindMinutesBefore: 0,
  },
  {
    id: id(1, 2),
    title: 'Strength at home',
    pattern: 'Every other day at 5:30 PM',
    weeklyTarget: 3,
    from: [17, 30],
    to: [18, 30],
    everyDays: 2,
    plan: STRENGTH_PLAN,
    remindMinutesBefore: 10,
  },
  {
    id: id(1, 3),
    title: 'Read a chapter',
    pattern: 'Every day at 9:00 PM',
    weeklyTarget: null,
    from: [21, 0],
    to: [21, 30],
    everyDays: 1,
    plan: null,
    remindMinutesBefore: null,
  },
]

interface OneOff {
  readonly day: number
  readonly title: string
  readonly from: readonly [number, number]
  /** Hours past 24 fall on the next day; null for no end. */
  readonly to: readonly [number, number] | null
  readonly more?: Partial<DemoEvent>
}

const ONE_OFFS: readonly OneOff[] = [
  {
    day: -2,
    title: 'Tidy the desk',
    from: [15, 0],
    to: [15, 30],
    more: { status: 'completed' },
  },
  { day: -1, title: 'Movie night', from: [22, 30], to: [24, 30], more: { color: 'violet' } },
  {
    day: 0,
    title: 'Library books due',
    from: [0, 0],
    to: [24, 0],
    more: { allDay: true, color: 'amber' },
  },
  {
    day: 0,
    title: 'Grocery run',
    from: [12, 0],
    to: [12, 45],
    more: { color: 'green', remindMinutesBefore: 15 },
  },
  {
    day: 1,
    title: 'Dentist',
    from: [10, 0],
    to: [11, 0],
    more: {
      fixed: true,
      location: 'Main Street',
      colorHex: '#d50000',
      remindMinutesBefore: 60,
    },
  },
  {
    day: 2,
    title: 'Call a friend',
    from: [16, 0],
    to: null,
    more: { color: 'blue', remindMinutesBefore: 5 },
  },
]

export function createDemoData(now: Date, timeZone: string): DemoData {
  const today = todayIn(now.getTime(), timeZone)
  const at = (day: number, [hour, minute]: readonly [number, number]): string =>
    instantAt(
      addDays(today, day + Math.floor(hour / 24)),
      hour % 24,
      minute,
      timeZone,
    ).toISOString()

  const event = (
    eventId: string,
    title: string,
    startAt: string,
    endAt: string | null,
    more: Partial<DemoEvent> | undefined,
  ): DemoEvent => ({
    id: eventId,
    title,
    startAt,
    endAt,
    allDay: false,
    status: 'pending',
    fixed: false,
    tracked: false,
    seriesId: null,
    location: null,
    description: null,
    plan: null,
    hasPlan: false,
    checkIn: null,
    color: null,
    colorHex: null,
    remindMinutesBefore: null,
    ...more,
  })

  const sessions = SERIES.flatMap((series, index) => {
    const days = Array.from({ length: SPAN_DAYS * 2 + 1 }, (_, i) => i - SPAN_DAYS).filter(
      (day) => day % series.everyDays === 0,
    )
    return days.map((day) => {
      const startAt = at(day, series.from)
      const endAt = at(day, series.to)
      // Past sessions are done, but for one now and then, and nothing before it has happened.
      const done = day <= 0 && day !== -3 && Date.parse(endAt) <= now.getTime()
      const checkIn: CheckIn | null = done
        ? { kind: 'day', answer: 'did', note: null, checkedInAt: endAt }
        : null
      return event(id(2 + index, day + SPAN_DAYS), series.title, startAt, endAt, {
        tracked: true,
        seriesId: series.id,
        plan: series.plan,
        hasPlan: series.plan !== null,
        status: done ? 'completed' : 'pending',
        checkIn,
        remindMinutesBefore: series.remindMinutesBefore,
      })
    })
  })

  // As the site stores it, an all-day event ends at the last minute of its day, not at midnight.
  const lastMinute = (midnight: string): string =>
    new Date(Date.parse(midnight) - MINUTE_MS).toISOString()

  const oneOffs = ONE_OFFS.map(({ day, title, from, to, more }, index) => {
    const end = to === null ? null : at(day, to)
    const endAt = end !== null && more?.allDay ? lastMinute(end) : end
    return event(id(9, index), title, at(day, from), endAt, more)
  })

  return {
    profile: {
      id: 'demo',
      name: null,
      timeZone,
      massUnit: 'kg',
      distanceUnit: 'km',
      use24h: false,
      remindersEnabled: false,
    },
    habits: SERIES.map(({ id: seriesId, title, pattern, weeklyTarget }) => ({
      id: seriesId,
      title,
      pattern,
      weeklyTarget,
    })),
    events: [...sessions, ...oneOffs],
  }
}
