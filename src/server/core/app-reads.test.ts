// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// The phone app's read core (docs/agents/api-v1.md): what it asks the shared
// queries for and the shape it answers in. That each query binds its owner is
// read-rows.test.ts, reads.test.ts and tests/integration/api-v1-reads.pg.test.ts.

const rows = vi.hoisted(() => ({
  personRow: vi.fn(),
  readsOn24hClock: vi.fn(),
  profilePrefs: vi.fn(),
  storedTimeZone: vi.fn(),
  scheduleRows: vi.fn(),
  eventRow: vi.fn(),
  checkInRows: vi.fn(),
  checkInRow: vi.fn(),
  trackedSeries: vi.fn(),
}))
const reportMessage = vi.hoisted(() => vi.fn())
const importedColors = vi.hoisted(() => vi.fn())

vi.mock('@/db', () => ({ db: {} }))
vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/report-error', () => ({ reportMessage }))
vi.mock('@/server/google-import/links', () => ({ importedColors }))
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
  type ApiSchedule,
} from '@/lib/api-v1/contract'
import { wholeEventResults } from '@/lib/day-check-in'
import { NOT_FOUND } from '@/lib/refusals'
import { appAccountId } from '@/server/core/app-account-id'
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
    remindMinutesBefore: 15,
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
  rows.profilePrefs.mockResolvedValue({ use24h: false, remindersEnabled: false })
  rows.scheduleRows.mockResolvedValue([])
  rows.checkInRows.mockResolvedValue([])
  rows.trackedSeries.mockResolvedValue([])
  importedColors.mockResolvedValue({ events: new Map(), series: new Map() })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('getAppProfileFor', () => {
  it('answers the account id, the name, zone, units and clock, and nothing else', async () => {
    rows.personRow.mockResolvedValue({
      name: null,
      timezone: 'Not/AZone',
      massUnit: 'kg',
      distanceUnit: 'km',
    })
    rows.profilePrefs.mockResolvedValue({ use24h: true, remindersEnabled: true })
    const data = {
      id: appAccountId(USER),
      name: null,
      timeZone: 'UTC',
      massUnit: 'kg',
      distanceUnit: 'km',
      use24h: true,
      remindersEnabled: true,
    }
    await expect(getAppProfileFor(USER)).resolves.toEqual({ data })
    expect(profileSchema.parse(data)).toEqual(data)
    expect(rows.personRow).toHaveBeenCalledExactlyOnceWith(USER)
    expect(rows.profilePrefs).toHaveBeenCalledExactlyOnceWith(USER)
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
        remindMinutesBefore: null,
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
          colorHex: null,
          remindMinutesBefore: 15,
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
          colorHex: null,
          remindMinutesBefore: null,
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
        colorHex: null,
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

describe('the reminder lead time', () => {
  it.each([
    ['none', null, false],
    ['at the start', 0, false],
    ['ahead', 15, false],
    ['on an all-day event', 30, true],
  ])('is answered as stored: %s', async (_, remindMinutesBefore, allDay) => {
    const stored = event({ remindMinutesBefore, allDay })
    rows.scheduleRows.mockResolvedValue([stored])
    rows.eventRow.mockResolvedValue(stored)
    await expect(getAppScheduleFor(USER, WEEK)).resolves.toMatchObject({
      data: { events: [{ remindMinutesBefore, allDay }] },
    })
    const one = await getAppEventFor(USER, EVENT)
    expect(one).toMatchObject({ data: { remindMinutesBefore, allDay } })
    expect(eventSchema.parse((one as { data: unknown }).data)).toMatchObject({
      remindMinutesBefore,
    })
  })
})

describe('the calendar colour of an imported event', () => {
  const ONE_OFF = '44444444-4444-4444-8444-aaaaaaaaaaaa'
  const SESSION = '55555555-5555-4555-8555-aaaaaaaaaaaa'
  const OWN = '66666666-6666-4666-8666-aaaaaaaaaaaa'
  const ALL_DAY = '77777777-7777-4777-8777-aaaaaaaaaaaa'
  const ORDINARY = '88888888-8888-4888-8888-aaaaaaaaaaaa'
  const IMPORTED_SERIES = '99999999-9999-4999-8999-aaaaaaaaaaaa'
  const COLORS = {
    events: new Map([
      [ONE_OFF, '#0b8043'],
      [OWN, '#d50000'],
      [ALL_DAY, '#8e24aa'],
    ]),
    series: new Map([[IMPORTED_SERIES, '#3f51b5']]),
  }
  const plain = { color: null, seriesId: null }

  it('is answered for each event as the web calendar draws it, in one read', async () => {
    importedColors.mockResolvedValue(COLORS)
    rows.scheduleRows.mockResolvedValue([
      event({ ...plain, id: ONE_OFF }),
      event({ color: null, id: SESSION, seriesId: IMPORTED_SERIES }),
      event({ id: OWN, seriesId: null, color: 'teal' }),
      event({ ...plain, id: ALL_DAY, allDay: true }),
      event({ ...plain, id: ORDINARY }),
    ])
    const result = await getAppScheduleFor(USER, WEEK)
    const { events } = (result as { data: ApiSchedule }).data
    expect(events.map(({ id, color, colorHex }) => [id, color, colorHex])).toEqual([
      [ONE_OFF, null, '#0b8043'],
      [SESSION, null, '#3f51b5'],
      [OWN, 'teal', null],
      [ALL_DAY, null, '#8e24aa'],
      [ORDINARY, null, null],
    ])
    expect(importedColors).toHaveBeenCalledExactlyOnceWith(USER)
  })

  it('is answered on one event', async () => {
    importedColors.mockResolvedValue(COLORS)
    rows.eventRow.mockResolvedValue(event({ ...plain, id: ONE_OFF }))
    const result = await getAppEventFor(USER, ONE_OFF)
    expect(result).toMatchObject({ data: { color: null, colorHex: '#0b8043' } })
    expect(eventSchema.parse((result as { data: unknown }).data)).toMatchObject({
      colorHex: '#0b8043',
    })
    expect(importedColors).toHaveBeenCalledExactlyOnceWith(USER)
  })

  it('is not looked up when every event has a colour of its own, or there is none', async () => {
    rows.scheduleRows.mockResolvedValue([event()])
    await getAppScheduleFor(USER, WEEK)
    rows.eventRow.mockResolvedValue(event())
    await getAppEventFor(USER, EVENT)
    rows.scheduleRows.mockResolvedValue([])
    await getAppScheduleFor(USER, WEEK)
    expect(importedColors).not.toHaveBeenCalled()
  })

  it('fails the read when it cannot be looked up', async () => {
    importedColors.mockRejectedValue(new Error('neon down'))
    rows.scheduleRows.mockResolvedValue([event({ color: null })])
    await expect(getAppScheduleFor(USER, WEEK)).resolves.toEqual({ error: READ_FAILED })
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
