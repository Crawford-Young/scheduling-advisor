// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The phone app's read core (docs/agents/api-v1.md): what it asks the shared
// queries for and the shape it answers in. That each query binds its owner is
// read-rows.test.ts, reads.test.ts and tests/integration/api-v1-reads.pg.test.ts.

const rows = vi.hoisted(() => ({
  personRow: vi.fn(),
  readsOn24hClock: vi.fn(),
  storedTimeZone: vi.fn(),
  scheduleRows: vi.fn(),
  eventRow: vi.fn(),
  checkInRows: vi.fn(),
  checkInRow: vi.fn(),
  trackedSeries: vi.fn(),
}))
const reportMessage = vi.hoisted(() => vi.fn())

vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportMessage }))
vi.mock('@/server/core/read-rows', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/read-rows')>()),
  ...rows,
}))

import {
  MAX_API_SCHEDULE_EVENTS,
  eventSchema,
  habitsSchema,
  profileSchema,
  scheduleSchema,
} from '@/lib/api-v1/contract'
import { wholeEventResults } from '@/lib/day-check-in'
import { NOT_FOUND } from '@/lib/refusals'
import {
  getAppEventFor,
  getAppHabitsFor,
  getAppProfileFor,
  getAppScheduleFor,
} from '@/server/core/app-reads'
import { READ_FAILED, type EventRow } from '@/server/core/read-rows'

const USER = 'user-a'
const EVENT = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const BARE = '22222222-2222-4222-8222-aaaaaaaaaaaa'
const SERIES = '33333333-3333-4333-8333-aaaaaaaaaaaa'
const WEEK = { from: '2027-01-04', to: '2027-01-10' }
const CHECKED = new Date('2027-01-05T02:00:00.000Z')

const PLAN = {
  routes: [
    {
      id: 'gym',
      name: 'Gym',
      items: [
        {
          id: 'squat',
          name: 'Goblet  squat\n(slow)',
          dose: { kind: 'sets', sets: 3, repsMin: 8, repsMax: 10, restSec: 60 },
          cues: ['Chest up', 'Knees out'],
        },
        { id: 'run', name: 'Run', dose: { kind: 'duration', minutes: 5 }, cues: [] },
      ],
    },
    {
      id: 'home',
      name: 'Home',
      items: [{ id: 'walk', name: 'Walk', dose: { kind: 'duration', minutes: 20 }, cues: [] }],
    },
  ],
}

function event(over: Partial<EventRow> = {}): EventRow {
  return {
    id: EVENT,
    title: 'Leg day\nheavy',
    // 19:00 on January 4 in Chicago, already January 5 in UTC.
    startAt: new Date('2027-01-05T01:00:00.000Z'),
    endAt: new Date('2027-01-05T02:00:00.000Z'),
    allDay: false,
    status: 'pending',
    fixed: true,
    tracked: true,
    seriesId: SERIES,
    location: 'Gym',
    color: 'teal',
    description: 'Bring shoes',
    details: [{ id: 'x1', kind: 'exercise', plan: PLAN, shared: true }],
    ...over,
  } as EventRow
}

const checkIn = {
  id: 'c1',
  routeId: null,
  results: wholeEventResults('did', 'ok'),
  updatedAt: CHECKED,
}

beforeEach(() => {
  vi.resetAllMocks()
  rows.storedTimeZone.mockResolvedValue('America/Chicago')
  rows.readsOn24hClock.mockResolvedValue(false)
  rows.scheduleRows.mockResolvedValue([])
  rows.checkInRows.mockResolvedValue([])
  rows.trackedSeries.mockResolvedValue([])
})
afterEach(() => {
  vi.useRealTimers()
})

describe('getAppProfileFor', () => {
  it('answers the name, zone, units and clock, and nothing else', async () => {
    rows.personRow.mockResolvedValue({
      name: null,
      timezone: 'Not/AZone',
      massUnit: 'kg',
      distanceUnit: 'km',
    })
    rows.readsOn24hClock.mockResolvedValue(true)
    const data = { name: null, timeZone: 'UTC', massUnit: 'kg', distanceUnit: 'km', use24h: true }
    await expect(getAppProfileFor(USER)).resolves.toEqual({ data })
    expect(profileSchema.parse(data)).toEqual(data)
    expect(rows.personRow).toHaveBeenCalledExactlyOnceWith(USER)
    expect(rows.readsOn24hClock).toHaveBeenCalledExactlyOnceWith(USER)
  })

  it('fails for a person deleted since', async () => {
    rows.personRow.mockResolvedValue(undefined)
    await expect(getAppProfileFor(USER)).resolves.toEqual({ error: READ_FAILED })
  })
})

describe('getAppScheduleFor', () => {
  it('answers each event with its local date and check-in, the text as typed', async () => {
    rows.scheduleRows.mockResolvedValue([
      event(),
      event({
        id: BARE,
        seriesId: null,
        endAt: null,
        details: undefined,
        location: null,
        color: null,
      }),
    ])
    rows.checkInRows.mockResolvedValue([{ ...checkIn, eventId: EVENT }])
    const result = await getAppScheduleFor(USER, WEEK)
    const shared = {
      title: 'Leg day\nheavy',
      startAt: '2027-01-05T01:00:00.000Z',
      localDate: '2027-01-04',
      allDay: false,
      status: 'pending',
      fixed: true,
      tracked: true,
    }
    const data = {
      timeZone: 'America/Chicago',
      ...WEEK,
      truncated: false,
      events: [
        {
          ...shared,
          id: EVENT,
          endAt: '2027-01-05T02:00:00.000Z',
          seriesId: SERIES,
          location: 'Gym',
          color: 'teal',
          hasPlan: true,
          checkIn: { kind: 'day', answer: 'did', note: 'ok', checkedInAt: CHECKED.toISOString() },
        },
        {
          ...shared,
          id: BARE,
          endAt: null,
          seriesId: null,
          location: null,
          color: null,
          hasPlan: false,
          checkIn: null,
        },
      ],
    }
    expect(result).toEqual({ data })
    expect(scheduleSchema.parse(data)).toEqual(data)
    expect(rows.checkInRows).toHaveBeenCalledExactlyOnceWith(USER, [EVENT, BARE])
  })

  it('reads the range in the zone asked for, else in the stored one', async () => {
    await getAppScheduleFor(USER, { ...WEEK, timeZone: 'Asia/Tokyo' })
    expect(rows.storedTimeZone).not.toHaveBeenCalled()
    await getAppScheduleFor(USER, WEEK)
    expect(rows.storedTimeZone).toHaveBeenCalledExactlyOnceWith(USER)
    expect(rows.scheduleRows.mock.calls).toEqual([
      [USER, { ...WEEK, timeZone: 'Asia/Tokyo' }, MAX_API_SCHEDULE_EVENTS + 1],
      [USER, { ...WEEK, timeZone: 'America/Chicago' }, MAX_API_SCHEDULE_EVENTS + 1],
    ])
  })

  it('says when it was cut, and stays inside the contract', async () => {
    rows.scheduleRows.mockResolvedValue(
      Array.from({ length: MAX_API_SCHEDULE_EVENTS + 1 }, () => event()),
    )
    const result = await getAppScheduleFor(USER, WEEK)
    expect(result).toMatchObject({ data: { truncated: true } })
    expect((result as { data: { events: unknown[] } }).data.events).toHaveLength(
      MAX_API_SCHEDULE_EVENTS,
    )
  })

  it('answers one fixed string when the database fails', async () => {
    rows.scheduleRows.mockRejectedValue(new Error('neon down'))
    await expect(getAppScheduleFor(USER, WEEK)).resolves.toEqual({ error: READ_FAILED })
  })
})

describe('getAppEventFor', () => {
  it('answers the plan as data, in the page’s order, text untouched', async () => {
    rows.eventRow.mockResolvedValue(event())
    rows.checkInRow.mockResolvedValue(checkIn)
    const result = await getAppEventFor(USER, EVENT)
    expect(result).toMatchObject({
      data: {
        id: EVENT,
        description: 'Bring shoes',
        color: 'teal',
        hasPlan: true,
        plan: PLAN,
        checkIn: { kind: 'day', answer: 'did' },
      },
    })
    expect(eventSchema.safeParse((result as { data: unknown }).data).success).toBe(true)
    expect(rows.eventRow).toHaveBeenCalledExactlyOnceWith(USER, EVENT)
    expect(rows.checkInRow).toHaveBeenCalledExactlyOnceWith(USER, EVENT)
  })

  it('answers an event with no time, plan or check-in', async () => {
    rows.eventRow.mockResolvedValue(event({ startAt: null, endAt: null, details: undefined }))
    await expect(getAppEventFor(USER, EVENT)).resolves.toMatchObject({
      data: { startAt: null, endAt: null, hasPlan: false, plan: null, checkIn: null },
    })
  })

  it('answers a missing event and no id at all alike, looking up no check-in', async () => {
    rows.eventRow.mockResolvedValue(undefined)
    await expect(getAppEventFor(USER, EVENT)).resolves.toEqual({ error: NOT_FOUND })
    await expect(getAppEventFor(USER, "1' or '1'='1")).resolves.toEqual({ error: NOT_FOUND })
    expect(rows.eventRow).toHaveBeenCalledOnce()
    expect(rows.checkInRow).not.toHaveBeenCalled()
  })
})

describe('getAppHabitsFor', () => {
  const series = {
    freq: 'weekly',
    weekdays: [1, 3],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 1080,
    durationMin: 60,
    until: new Date('2027-06-01T00:00:00Z'),
  }

  it('answers this week’s count, the pattern without its end, and the week', async () => {
    // Saturday evening in Chicago, already Sunday (the next week) in UTC.
    const now = new Date('2027-01-10T02:00:00.000Z')
    vi.useFakeTimers({ now })
    const fit = { completed: 2, target: 3 }
    rows.trackedSeries.mockResolvedValue([
      { id: SERIES, title: 'Gym', series, fit, nextStartAt: new Date('2027-01-12T00:00:00Z') },
      { id: BARE, title: 'Run', series, fit: { completed: 0, target: null }, nextStartAt: null },
    ])
    const result = await getAppHabitsFor(USER, {})
    expect(result).toMatchObject({
      data: {
        timeZone: 'America/Chicago',
        weekStart: '2027-01-03',
        weekEnd: '2027-01-09',
        habits: [
          {
            id: SERIES,
            completedThisWeek: 2,
            weeklyTarget: 3,
            nextStartAt: '2027-01-12T00:00:00.000Z',
          },
          { id: BARE, completedThisWeek: 0, weeklyTarget: null, nextStartAt: null },
        ],
      },
    })
    const { data } = result as { data: { habits: { pattern: string }[] } }
    expect(habitsSchema.safeParse(data).success).toBe(true)
    expect(data.habits[0]!.pattern).toContain('Mon')
    expect(data.habits[0]!.pattern).not.toMatch(/until|Jun|May/)
    expect(rows.trackedSeries).toHaveBeenCalledExactlyOnceWith(USER, now, 'America/Chicago')
  })

  it('counts in the zone asked for', async () => {
    vi.useFakeTimers({ now: new Date('2027-01-10T02:00:00.000Z') })
    await expect(getAppHabitsFor(USER, { timeZone: 'UTC' })).resolves.toMatchObject({
      data: { timeZone: 'UTC', weekStart: '2027-01-10', habits: [] },
    })
    expect(rows.storedTimeZone).not.toHaveBeenCalled()
  })
})
