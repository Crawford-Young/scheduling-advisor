import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  UNTIL_END_HOUR,
  UNTIL_END_MINUTE,
  UNTIL_END_MS,
  UNTIL_END_SECOND,
  editTimeFields,
  newEventSeed,
  newHabitDefaults,
  repeatingTrackedSeed,
  nextFullHourRange,
  toEventCreateInput,
  toRepeatOnCreateInputs,
  toSeriesSubmitInput,
  type SeriesSubmitInput,
} from './event-form-submit'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { generateSeriesSeeds } from '@/lib/series-generation'

const ORIGINAL_TZ = process.env['TZ']
const SUITE_TZ = 'America/New_York'
const SANTIAGO = 'America/Santiago'
const NUUK = 'America/Nuuk'
const SCORESBYSUND = 'America/Scoresbysund'

const DETAILS: readonly DetailBlock[] = [
  { id: 'n1', kind: 'note', text: 'Bring water', shared: false },
]

beforeAll(() => {
  process.env['TZ'] = SUITE_TZ
})

// Reset after every test, pass or fail: a failed assertion must not leave the
// fake clock (or another zone) on for the tests that follow.
afterEach(() => {
  vi.useRealTimers()
  process.env['TZ'] = SUITE_TZ
})

// Assigning `undefined` to an env var stores the string "undefined", so an
// unset TZ is restored by deleting it.
afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env['TZ']
  else process.env['TZ'] = ORIGINAL_TZ
})

describe('nextFullHourRange', () => {
  it('starts at the next full local hour and runs one hour', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 0, 7, 9, 41))

    expect(nextFullHourRange()).toEqual({
      startAt: new Date(2026, 0, 7, 10, 0).toISOString(),
      endAt: new Date(2026, 0, 7, 11, 0).toISOString(),
    })
  })
})

describe('nextFullHourRange late at night', () => {
  it('never crosses midnight: from 22:00 it starts at 23:00 and ends at 23:59 the same day', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 0, 7, 22, 41))

    const range = nextFullHourRange()
    expect(range.startAt).toBe(new Date(2026, 0, 7, 23, 0).toISOString())
    expect(range.endAt).toBe(new Date(2026, 0, 7, UNTIL_END_HOUR, UNTIL_END_MINUTE).toISOString())
  })
})

// #191: the slot is one hour on the WALL clock, because the dialog reads both
// ends as local times of one date. Adding 60 real minutes to a start in a
// repeated fall-back hour gave an end that reads the same as the start.
describe('nextFullHourRange across a DST change (#191)', () => {
  function localHourMinute(iso: string): readonly [number, number] {
    const d = new Date(iso)
    return [d.getHours(), d.getMinutes()]
  }

  it('on a fall-back, ends an hour later on the wall clock, not at the repeated start hour', () => {
    // New York repeats 01:00-02:00 on 2026-11-01: 01:00 EDT is 05:00Z, 01:00 EST is 06:00Z.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-11-01T04:41:00.000Z')) // 00:41 EDT

    const range = nextFullHourRange()
    expect(range.startAt).toBe('2026-11-01T05:00:00.000Z') // 01:00 EDT
    expect(range.endAt).toBe('2026-11-01T07:00:00.000Z') // 02:00 EST
    expect(localHourMinute(range.startAt)).toEqual([1, 0])
    expect(localHourMinute(range.endAt)).toEqual([2, 0])
  })

  it('on a spring-forward, the end skips the missing hour', () => {
    // New York has no 02:00-03:00 on 2026-03-08: 01:00 EST is 06:00Z, 03:00 EDT is 07:00Z.
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-03-08T05:41:00.000Z')) // 00:41 EST

    const range = nextFullHourRange()
    expect(range.startAt).toBe('2026-03-08T06:00:00.000Z') // 01:00 EST
    expect(range.endAt).toBe('2026-03-08T07:00:00.000Z') // 03:00 EDT
    expect(localHourMinute(range.endAt)).toEqual([3, 0])
  })

  it('a fall-back that repeats 23:00 still ends at 23:59 that day, after the start', () => {
    // Santiago falls back at Saturday 2026-04-04 24:00 (UTC-3) to 23:00 (UTC-4),
    // so 23:00 happens at 02:00Z and again at 03:00Z.
    process.env['TZ'] = SANTIAGO
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-04-05T01:41:00.000Z')) // 22:41, UTC-3

    const range = nextFullHourRange()
    expect(range.startAt).toBe('2026-04-05T02:00:00.000Z') // 23:00, UTC-3
    expect(range.endAt).toBe('2026-04-05T03:59:00.000Z') // the later 23:59, UTC-4 (#871)
    expect(localHourMinute(range.startAt)).toEqual([23, 0])
    expect(localHourMinute(range.endAt)).toEqual([UNTIL_END_HOUR, UNTIL_END_MINUTE])
  })

  it.each([NUUK, SCORESBYSUND])(
    'a spring-forward that skips 23:00-24:00 ends on the start day, after the start (%s)',
    (zone) => {
      // Saturday 2026-03-28 23:00 (UTC-2) jumps to Sunday 00:00 (UTC-1) at 01:00Z,
      // so 23:59 does not exist; the day's last minute is 22:59.
      process.env['TZ'] = zone
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-03-28T23:41:00.000Z')) // 21:41, UTC-2

      const range = nextFullHourRange()
      expect(range.startAt).toBe('2026-03-29T00:00:00.000Z') // Saturday 22:00, UTC-2
      expect(range.endAt).toBe('2026-03-29T00:59:00.000Z') // Saturday 22:59, UTC-2
      expect(new Date(range.endAt).getDate()).toBe(new Date(range.startAt).getDate())
      expect(localHourMinute(range.endAt)).toEqual([22, 59])
    },
  )
})

describe('repeatingTrackedSeed', () => {
  it('seeds tracking on and a weekly rule on the start day', () => {
    vi.useFakeTimers()
    // Wednesday Jan 7 2026, 21:30 local → next hour 22:00 Wednesday.
    vi.setSystemTime(new Date(2026, 0, 7, 21, 30))

    expect(repeatingTrackedSeed()).toEqual({
      startAt: new Date(2026, 0, 7, 22, 0).toISOString(),
      endAt: new Date(2026, 0, 7, 23, 0).toISOString(),
      allDay: false,
      tracked: true,
      recurrence: { freq: 'weekly', weekdays: [3] },
    })
  })
})

describe('newEventSeed and newHabitDefaults', () => {
  afterEach(() => vi.useRealTimers())

  it('keeps the plain seed untracked and unrepeated, inside waking hours when given', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 0, 7, 23, 30))
    const windows = Array.from({ length: 7 }, () => ({ wake: 7, sleep: 23 }))

    expect(newEventSeed(windows)).toEqual({
      startAt: new Date(2026, 0, 8, 7).toISOString(),
      endAt: new Date(2026, 0, 8, 8).toISOString(),
      allDay: false,
    })
    expect(newEventSeed().startAt).toBe(new Date(2026, 0, 8, 0).toISOString())
  })

  it('marks the Events page seed alone', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 0, 7, 9, 30))
    expect(newHabitDefaults()).toEqual({ ...repeatingTrackedSeed(), asNewHabit: true })
  })
})

// Habits are only offered inside waking hours; windows are in hours, Sunday first.
describe('repeatingTrackedSeed with wake and sleep hours', () => {
  const week = (wake: number, sleep: number) => Array.from({ length: 7 }, () => ({ wake, sleep }))

  afterEach(() => {
    vi.useRealTimers()
  })

  function startAt(now: Date, windows: ReturnType<typeof week>): Date {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    return new Date(repeatingTrackedSeed(windows).startAt!)
  }

  // Wednesday Jan 7 2026.
  it('keeps the next full hour while awake', () => {
    expect(startAt(new Date(2026, 0, 7, 9, 30), week(7, 23))).toEqual(new Date(2026, 0, 7, 10))
  })

  it('moves to the next day at wake time, its weekday following', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 0, 7, 23, 30))

    expect(repeatingTrackedSeed(week(7, 23))).toMatchObject({
      startAt: new Date(2026, 0, 8, 7).toISOString(),
      endAt: new Date(2026, 0, 8, 8).toISOString(),
      recurrence: { freq: 'weekly', weekdays: [4] },
    })
  })

  it('does not offer the bedtime hour itself', () => {
    expect(startAt(new Date(2026, 0, 7, 22, 10), week(7, 23))).toEqual(new Date(2026, 0, 8, 7))
  })

  it('waits for the first full hour after a half-hour wake, later the same day', () => {
    expect(startAt(new Date(2026, 0, 7, 2, 0), week(7.5, 23))).toEqual(new Date(2026, 0, 7, 8))
  })

  it("uses each weekday's own window", () => {
    const windows = week(7, 23).map((w, day) => (day === 4 ? { wake: 11, sleep: 23 } : w))

    expect(startAt(new Date(2026, 0, 7, 23, 30), windows)).toEqual(new Date(2026, 0, 8, 11))
  })

  it('counts the small hours of a window that runs past midnight as awake', () => {
    expect(startAt(new Date(2026, 0, 7, 0, 10), week(10, 2))).toEqual(new Date(2026, 0, 7, 1))
    expect(startAt(new Date(2026, 0, 7, 3, 10), week(10, 2))).toEqual(new Date(2026, 0, 7, 10))
    expect(startAt(new Date(2026, 0, 7, 22, 10), week(10, 2))).toEqual(new Date(2026, 0, 7, 23))
  })

  it('keeps the next full hour when no window holds one', () => {
    expect(startAt(new Date(2026, 0, 7, 12, 10), week(9.25, 9.75))).toEqual(
      new Date(2026, 0, 7, 13),
    )
  })
})

describe('toEventCreateInput', () => {
  it('maps a one-off submit, defaulting optional fields and tracking off', () => {
    expect(
      toEventCreateInput({ title: 'Dentist', startAt: 'S', endAt: 'E', visibility: 'busy' }),
    ).toEqual({
      title: 'Dentist',
      startAt: 'S',
      endAt: 'E',
      allDay: false,
      color: null,
      visibility: 'busy',
      location: null,
      description: null,
      tracked: false,
      fixed: false,
      weeklyTarget: null,
    })
  })

  it('carries tracking and the remaining fields through', () => {
    expect(
      toEventCreateInput({
        title: 'Hike',
        startAt: null,
        endAt: null,
        allDay: true,
        color: 'green',
        location: 'Trail',
        description: 'Long one',
        tracked: true,
        weeklyTarget: 1,
        details: DETAILS,
      }),
    ).toMatchObject({
      startAt: null,
      endAt: null,
      allDay: true,
      color: 'green',
      location: 'Trail',
      description: 'Long one',
      tracked: true,
      weeklyTarget: 1,
      details: DETAILS,
    })
  })

  // cybond-specs#8: the dialog's Shared toggles ride through as-is; absent
  // stays absent so the server resolves the user's shareDetailsByDefault.
  it('carries the location and description Shared flags', () => {
    const input = toEventCreateInput({
      title: 'Lunch',
      locationVisible: true,
      descriptionVisible: false,
    })
    expect(input.locationVisible).toBe(true)
    expect(input.descriptionVisible).toBe(false)
  })

  it('leaves the Shared flags absent when the submit carries none', () => {
    const input = toEventCreateInput({ title: 'Lunch' })
    expect(input.locationVisible).toBeUndefined()
    expect(input.descriptionVisible).toBeUndefined()
  })
})

describe('toSeriesSubmitInput', () => {
  it('sends the extra times a day when the dialog has some, and no key otherwise', () => {
    const values = {
      title: 'Run',
      startAt: start.toISOString(),
      endAt: end.toISOString(),
      visibility: 'friends',
      recurrence: { freq: 'daily' },
    } as const
    const slots = [{ slot: 1, startMinutes: 1080, durationMin: 45 }]
    expect(toSeriesSubmitInput({ ...values, slots }).slots).toEqual(slots)
    expect(toSeriesSubmitInput(values)).not.toHaveProperty('slots')
  })

  // Built per test: the describe body runs before beforeAll pins the TZ.
  let start: Date
  let end: Date
  beforeEach(() => {
    start = new Date(2026, 0, 7, 7, 30)
    end = new Date(2026, 0, 7, 8, 15)
  })

  it('maps the rule, local start minutes, duration, anchor, zone and inclusive until', () => {
    const input = toSeriesSubmitInput({
      title: 'Run',
      startAt: start.toISOString(),
      endAt: end.toISOString(),
      visibility: 'friends',
      tracked: true,
      weeklyTarget: 3,
      recurrence: { freq: 'weekly', weekdays: [1, 3, 5], until: '2026-03-31' },
    })

    expect(input).toEqual({
      title: 'Run',
      description: null,
      location: null,
      color: null,
      visibility: 'friends',
      tracked: true,
      fixed: false,
      weeklyTarget: 3,
      freq: 'weekly',
      weekdays: [1, 3, 5],
      dayOfMonth: undefined,
      nthOrdinal: undefined,
      nthWeekday: undefined,
      month: undefined,
      startMinutes: 450,
      durationMin: 45,
      timeZone: 'America/New_York',
      anchorStartAt: start.toISOString(),
      until: new Date(
        2026,
        2,
        31,
        UNTIL_END_HOUR,
        UNTIL_END_MINUTE,
        UNTIL_END_SECOND,
        UNTIL_END_MS,
      ),
    })
    expect(input).not.toHaveProperty('activityId')
  })

  it('defaults tracking on (a series is a habit, #798) and until to null', () => {
    const input = toSeriesSubmitInput({
      title: 'Sync',
      startAt: start.toISOString(),
      endAt: end.toISOString(),
      description: 'd',
      location: 'l',
      color: 'blue',
      recurrence: { freq: 'monthly', dayOfMonth: 7 },
      details: DETAILS,
    })

    expect(input).toMatchObject({
      details: DETAILS,
      description: 'd',
      location: 'l',
      color: 'blue',
      tracked: true,
      weeklyTarget: null,
      dayOfMonth: 7,
      until: null,
    })
  })

  it('carries the location and description Shared flags (fill fields)', () => {
    const input = toSeriesSubmitInput({
      title: 'Run',
      startAt: start.toISOString(),
      endAt: end.toISOString(),
      locationVisible: false,
      descriptionVisible: true,
      recurrence: { freq: 'daily' },
    })
    expect(input.locationVisible).toBe(false)
    expect(input.descriptionVisible).toBe(true)
  })

  it('sends the series id the dialog named, and none when it named none (#646)', () => {
    const values = {
      title: 'Run',
      startAt: start.toISOString(),
      endAt: end.toISOString(),
      recurrence: { freq: 'daily' as const },
    }
    const seriesId = '646e8400-e29b-41d4-a716-446655440646'

    expect(toSeriesSubmitInput({ ...values, seriesId }).id).toBe(seriesId)
    expect(toSeriesSubmitInput(values)).not.toHaveProperty('id')
  })

  // #294: the rule stores the slot's wall-clock length, which every
  // occurrence keeps, so a slot saved on a DST night is not stretched or cut.
  it('takes the duration from wall-clock times across a fall-back', () => {
    // New York 2026-11-01: 01:00 EDT (05:00Z) to 02:00 EST (07:00Z) is two
    // real hours but one hour on the clock.
    const input = toSeriesSubmitInput({
      title: 'Run',
      startAt: '2026-11-01T05:00:00.000Z',
      endAt: '2026-11-01T07:00:00.000Z',
      recurrence: { freq: 'daily' },
    })
    expect(input).toMatchObject({ startMinutes: 60, durationMin: 60 })
  })

  it('takes the duration from wall-clock times across a spring-forward', () => {
    // New York 2026-03-08: 01:00 EST (06:00Z) to 03:00 EDT (07:00Z) is one
    // real hour but two hours on the clock.
    const input = toSeriesSubmitInput({
      title: 'Run',
      startAt: '2026-03-08T06:00:00.000Z',
      endAt: '2026-03-08T07:00:00.000Z',
      recurrence: { freq: 'daily' },
    })
    expect(input).toMatchObject({ startMinutes: 60, durationMin: 120 })
  })

  it('counts a wall-clock duration that runs past midnight', () => {
    const input = toSeriesSubmitInput({
      title: 'Shift',
      startAt: new Date(2026, 0, 7, 23, 0).toISOString(),
      endAt: new Date(2026, 0, 8, 0, 30).toISOString(),
      recurrence: { freq: 'daily' },
    })
    expect(input.durationMin).toBe(90)
  })
})

// #616: a time typed in a spring-forward gap builds an instant past the gap
// (`buildIso`, the local Date constructor), so the dialog sends the typed slot
// too. The rule stores it as typed, and the anchor is where generation puts
// that slot on its own day, so the first day's occurrence is generated.
describe('toSeriesSubmitInput with a time typed in a spring-forward gap (#616)', () => {
  // createSeriesFor seeds generation's high-water mark one minute before the
  // anchor (`anchorMark`, src/server/core/series.ts); generation then keeps
  // only the slots strictly after it.
  const ANCHOR_MARK_MS = 60_000
  const DAYS_GENERATED = 2
  const MS_PER_DAY = 86_400_000

  // Each [startAt, endAt] generation makes for the input's first days, from
  // `dayStart` (the typed day's local midnight), as a create's generation would.
  function firstOccurrences(input: SeriesSubmitInput, dayStart: string): string[][] {
    const from = new Date(dayStart)
    const seeds = generateSeriesSeeds({
      series: {
        title: input.title,
        description: null,
        location: null,
        color: null,
        visibility: 'busy',
        locationVisible: false,
        descriptionVisible: false,
        tracked: false,
        weeklyTarget: null,
        fixed: false,
        remindMinutesBefore: null,
        details: [],
        freq: input.freq,
        weekdays: input.weekdays ?? null,
        dayOfMonth: null,
        nthOrdinal: null,
        nthWeekday: null,
        month: null,
        startMinutes: input.startMinutes,
        durationMin: input.durationMin,
        timeZone: input.timeZone,
        until: input.until,
        generatedThrough: new Date(new Date(input.anchorStartAt).getTime() - ANCHOR_MARK_MS),
        slots: [],
        dayVariants: [],
      },
      window: { from, to: new Date(from.getTime() + DAYS_GENERATED * MS_PER_DAY) },
    })
    return seeds.map((seed) => [seed.startAt.toISOString(), seed.endAt.toISOString()])
  }

  it('stores 02:30–03:00 on the New York change day as typed and generates that day', () => {
    // 02:30 is skipped: the dialog builds 03:30 EDT (07:30Z); 03:00 EDT is 07:00Z.
    const input = toSeriesSubmitInput({
      title: 'Run',
      startAt: new Date(2026, 2, 8, 2, 30).toISOString(),
      endAt: new Date(2026, 2, 8, 3, 0).toISOString(),
      wallClockSlot: { startMinutes: 150, durationMin: 30 },
      recurrence: { freq: 'daily' },
    })
    expect(input).toMatchObject({ startMinutes: 150, durationMin: 30 })
    // Generation puts 02:30 at the gap's end, 03:00 EDT.
    expect(input.anchorStartAt).toBe('2026-03-08T07:00:00.000Z')
    expect(firstOccurrences(input, '2026-03-08T05:00:00.000Z')).toEqual([
      ['2026-03-08T07:00:00.000Z', '2026-03-08T07:30:00.000Z'],
      ['2026-03-09T06:30:00.000Z', '2026-03-09T07:00:00.000Z'],
    ])
  })

  it('stores 23:15–23:45 on the Nuuk change day as typed and generates that day', () => {
    process.env['TZ'] = NUUK
    // Nuuk's gap runs 23:00–24:00 on Saturday 2026-03-28: the dialog builds
    // 23:15 as Sunday 00:15 (01:15Z), and generation moves it back by the
    // gap's length to keep its day, Saturday 22:15 (00:15Z).
    const input = toSeriesSubmitInput({
      title: 'Run',
      startAt: new Date(2026, 2, 28, 23, 15).toISOString(),
      endAt: new Date(2026, 2, 28, 23, 45).toISOString(),
      wallClockSlot: { startMinutes: 1395, durationMin: 30 },
      recurrence: { freq: 'daily' },
    })
    expect(input).toMatchObject({ startMinutes: 1395, durationMin: 30 })
    expect(input.anchorStartAt).toBe('2026-03-29T00:15:00.000Z')
    // The first slot's end is in the gap too, so it ends where the gap does.
    expect(firstOccurrences(input, '2026-03-28T02:00:00.000Z')).toEqual([
      ['2026-03-29T00:15:00.000Z', '2026-03-29T01:00:00.000Z'],
      ['2026-03-30T00:15:00.000Z', '2026-03-30T00:45:00.000Z'],
    ])
  })

  it('keeps the anchor at the typed start when only the end is in the gap', () => {
    // 01:30 EST (06:30Z) exists; the typed 02:00 end builds 03:00 EDT.
    const input = toSeriesSubmitInput({
      title: 'Run',
      startAt: new Date(2026, 2, 8, 1, 30).toISOString(),
      endAt: new Date(2026, 2, 8, 2, 0).toISOString(),
      wallClockSlot: { startMinutes: 90, durationMin: 30 },
      recurrence: { freq: 'daily' },
    })
    expect(input).toMatchObject({
      startMinutes: 90,
      durationMin: 30,
      anchorStartAt: '2026-03-08T06:30:00.000Z',
    })
  })
})

describe('fixed passthrough (cybond-specs#9)', () => {
  it('toEventCreateInput carries fixed, defaulting to false', () => {
    expect(toEventCreateInput({ title: 'Work', fixed: true })).toMatchObject({ fixed: true })
    expect(toEventCreateInput({ title: 'Lunch' })).toMatchObject({ fixed: false })
  })

  it('toSeriesSubmitInput carries fixed, defaulting to false', () => {
    const values = {
      title: 'Work',
      startAt: new Date(2026, 0, 5, 9, 0).toISOString(),
      endAt: new Date(2026, 0, 5, 17, 0).toISOString(),
      recurrence: { freq: 'daily' as const },
    }
    expect(toSeriesSubmitInput({ ...values, fixed: true })).toMatchObject({ fixed: true })
    expect(toSeriesSubmitInput(values)).toMatchObject({ fixed: false })
  })
})

// cybond-specs#5: the dialog's Remind me choice rides through as-is; absent
// (the select was not shown) stays absent so the action applies its default.
describe('remindMinutesBefore passthrough (cybond-specs#5)', () => {
  const seriesValues = {
    title: 'Run',
    startAt: new Date(2026, 0, 5, 7, 0).toISOString(),
    endAt: new Date(2026, 0, 5, 8, 0).toISOString(),
    recurrence: { freq: 'daily' as const },
  }

  it('toEventCreateInput carries the lead time, including at-start and off', () => {
    expect(toEventCreateInput({ title: 'Lift', remindMinutesBefore: 30 })).toMatchObject({
      remindMinutesBefore: 30,
    })
    expect(toEventCreateInput({ title: 'Lift', remindMinutesBefore: 0 })).toMatchObject({
      remindMinutesBefore: 0,
    })
    expect(toEventCreateInput({ title: 'Lift', remindMinutesBefore: null })).toMatchObject({
      remindMinutesBefore: null,
    })
  })

  it('toEventCreateInput leaves the lead time absent when the submit carries none', () => {
    expect(toEventCreateInput({ title: 'Lunch' }).remindMinutesBefore).toBeUndefined()
  })

  it('toSeriesSubmitInput carries the lead time (a fill field)', () => {
    expect(toSeriesSubmitInput({ ...seriesValues, remindMinutesBefore: 10 })).toMatchObject({
      remindMinutesBefore: 10,
    })
    expect(toSeriesSubmitInput({ ...seriesValues, remindMinutesBefore: null })).toMatchObject({
      remindMinutesBefore: null,
    })
  })

  it('toSeriesSubmitInput leaves the lead time absent when the submit carries none', () => {
    expect(toSeriesSubmitInput(seriesValues).remindMinutesBefore).toBeUndefined()
  })
})

describe('editTimeFields (cybond-specs#9)', () => {
  // What the dialog emits for an untouched save of a stored 09:00:30 event:
  // the time re-built to the minute, so it no longer equals the stored value.
  const untouched = {
    title: 'Work',
    startAt: '2026-07-02T09:00:00.000Z',
    endAt: '2026-07-02T17:00:00.000Z',
    allDay: false,
  }

  it('sends no time fields while a stored fixed event stays fixed', () => {
    expect(editTimeFields({ ...untouched, fixed: true }, true, undefined)).toEqual({})
  })

  it('sends the new time when Fixed is turned off in the same save', () => {
    expect(editTimeFields({ ...untouched, fixed: false }, true, undefined)).toEqual({
      startAt: untouched.startAt,
      endAt: untouched.endAt,
      allDay: false,
    })
  })

  it('sends the time for an event that was not fixed, even when it is being fixed', () => {
    expect(editTimeFields({ ...untouched, fixed: true }, false, undefined)).toEqual({
      startAt: untouched.startAt,
      endAt: untouched.endAt,
      allDay: false,
    })
  })

  it('falls back to null times and not-all-day when the submit has none', () => {
    expect(editTimeFields({ title: 'x' }, false, undefined)).toEqual({
      startAt: null,
      endAt: null,
      allDay: false,
    })
  })
})

// #139 review: the dialog has one date, so it re-builds a stored timed row that
// spans more than a day (Google import, MCP and Cy can store one) as at most a
// day, and a fall-back row whose end reads before its start as a day longer.
// While the date, the times and All day read as stored, a save sends no time
// and the stored instants stay as they are. Suite zone: America/New_York.
describe('editTimeFields: a time that reads as stored (#139)', () => {
  // Mon 6 Jul 2026 18:00 EDT to Wed 8 Jul 12:00 EDT: the end's clock is before the start's.
  const LONG_BEFORE = { start: '2026-07-06T22:00:00.000Z', end: '2026-07-08T16:00:00.000Z' }
  // Mon 6 Jul 2026 09:00 EDT to Wed 8 Jul 17:00 EDT: the end's clock is after the start's.
  const LONG_AFTER = { start: '2026-07-06T13:00:00.000Z', end: '2026-07-08T21:00:00.000Z' }
  // Sun 1 Nov 2026, New York falls back: 01:50 EDT to 01:10 EST is 20 real minutes.
  const FALL_BACK = { start: '2026-11-01T05:50:00.000Z', end: '2026-11-01T06:10:00.000Z' }

  it('sends no time for a row over a day long whose end clock is before its start', () => {
    // What the dialog builds untouched: 18:00 to 12:00, the end on the next day.
    const values = { title: 'Trip', startAt: LONG_BEFORE.start, endAt: '2026-07-07T16:00:00.000Z' }
    expect(editTimeFields(values, false, LONG_BEFORE)).toEqual({})
  })

  it('sends no time for a row over a day long whose end clock is after its start', () => {
    // What the dialog builds untouched: 09:00 to 17:00 on the start's day.
    const values = { title: 'Trip', startAt: LONG_AFTER.start, endAt: '2026-07-06T21:00:00.000Z' }
    expect(editTimeFields(values, false, LONG_AFTER)).toEqual({})
  })

  it('sends no time for a fall-back row whose end reads before its start', () => {
    // What the dialog builds untouched: 01:50 EDT to 01:10 EST the next day.
    const values = { title: 'Feed', startAt: FALL_BACK.start, endAt: '2026-11-02T06:10:00.000Z' }
    expect(editTimeFields(values, false, FALL_BACK)).toEqual({})
  })

  it('sends no time for an all-day row on its own start day, whatever its end', () => {
    const stored = {
      start: '2026-07-06T04:00:00.000Z',
      end: '2026-07-09T03:59:00.000Z',
      allDay: true,
    }
    const values = {
      title: 'Trip',
      startAt: '2026-07-06T04:00:00.000Z',
      endAt: '2026-07-07T03:59:00.000Z',
      allDay: true,
    }
    expect(editTimeFields(values, false, stored)).toEqual({})
  })

  it('sends the time once the start, the end, the date or All day changes', () => {
    const base = {
      title: 'Trip',
      startAt: LONG_BEFORE.start,
      endAt: '2026-07-07T16:00:00.000Z',
      allDay: false,
    }
    const changed = [
      { ...base, startAt: '2026-07-06T23:00:00.000Z' },
      { ...base, endAt: '2026-07-07T17:00:00.000Z' },
      { ...base, startAt: '2026-07-07T22:00:00.000Z', endAt: '2026-07-08T16:00:00.000Z' },
      {
        ...base,
        startAt: '2026-07-06T04:00:00.000Z',
        endAt: '2026-07-07T03:59:00.000Z',
        allDay: true,
      },
    ]
    for (const values of changed) {
      expect(editTimeFields(values, false, LONG_BEFORE)).toEqual({
        startAt: values.startAt,
        endAt: values.endAt,
        allDay: values.allDay,
      })
    }
  })

  it('sends a time typed in a spring-forward gap even where its instants read as stored', () => {
    // Sun 8 Mar 2026: 02:30 does not exist, so the typed 02:30-04:00 builds 03:30-04:00 EDT.
    const stored = { start: '2026-03-08T07:30:00.000Z', end: '2026-03-08T08:00:00.000Z' }
    const values = {
      title: 'Gap',
      startAt: stored.start,
      endAt: stored.end,
      wallClockSlot: { startMinutes: 150, durationMin: 90 },
    }
    expect(editTimeFields(values, false, stored)).toMatchObject({ startAt: stored.start })
  })

  it('sends the time when either side has no instants to compare', () => {
    const values = { title: 'Trip', startAt: LONG_AFTER.start, endAt: LONG_AFTER.end }
    expect(editTimeFields(values, false, undefined)).toMatchObject({ startAt: LONG_AFTER.start })
    expect(editTimeFields(values, false, { ...LONG_AFTER, start: null })).toMatchObject({
      startAt: LONG_AFTER.start,
    })
    expect(editTimeFields(values, false, { ...LONG_AFTER, end: null })).toMatchObject({
      startAt: LONG_AFTER.start,
    })
    expect(editTimeFields({ ...values, startAt: null }, false, LONG_AFTER)).toMatchObject({
      startAt: null,
    })
    expect(editTimeFields({ ...values, endAt: null }, false, LONG_AFTER)).toMatchObject({
      endAt: null,
    })
  })
})

describe('toRepeatOnCreateInputs (cybond-specs#19)', () => {
  // Tue 6 Jan 2026 04:00–05:00 in the suite's New York zone.
  const base = {
    title: 'Stretch',
    startAt: '2026-01-06T09:00:00.000Z',
    endAt: '2026-01-06T10:00:00.000Z',
    allDay: false,
    fixed: true,
    visibility: 'friends' as const,
  }

  it('returns the one event unchanged when no extra day is picked', () => {
    expect(toRepeatOnCreateInputs(base)).toEqual([toEventCreateInput(base)])
    expect(toRepeatOnCreateInputs({ ...base, repeatOn: [] })).toEqual([toEventCreateInput(base)])
  })

  it("adds one one-off copy per picked weekday of the event's Sunday-first week", () => {
    const inputs = toRepeatOnCreateInputs({ ...base, repeatOn: [4, 0] })
    expect(inputs.map((i) => [i.startAt, i.endAt])).toEqual([
      ['2026-01-04T09:00:00.000Z', '2026-01-04T10:00:00.000Z'],
      ['2026-01-06T09:00:00.000Z', '2026-01-06T10:00:00.000Z'],
      ['2026-01-08T09:00:00.000Z', '2026-01-08T10:00:00.000Z'],
    ])
    // Every copy carries the same fields; none is a series.
    for (const input of inputs) {
      expect(input).toMatchObject({ title: 'Stretch', fixed: true, visibility: 'friends' })
      expect(input).not.toHaveProperty('recurrence')
    }
  })

  it('returns the one event when it has no time (nothing to repeat from)', () => {
    const untimed = { ...base, startAt: null, endAt: null, repeatOn: [3] }
    expect(toRepeatOnCreateInputs(untimed)).toEqual([toEventCreateInput(untimed)])
  })

  it("ignores the event's own weekday if it is listed", () => {
    expect(toRepeatOnCreateInputs({ ...base, repeatOn: [2] })).toHaveLength(1)
  })
})
