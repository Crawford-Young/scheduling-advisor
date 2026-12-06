import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  editTimeFields,
  newHabitDefaults,
  nextFullHourRange,
  toEventCreateInput,
  toRepeatOnCreateInputs,
  toSeriesSubmitInput,
} from './event-form-submit'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'

const ORIGINAL_TZ = process.env['TZ']

const DETAILS: readonly DetailBlock[] = [
  { id: 'n1', kind: 'note', text: 'Bring water', shared: false },
]

beforeAll(() => {
  process.env['TZ'] = 'America/New_York'
})

afterAll(() => {
  process.env['TZ'] = ORIGINAL_TZ
  vi.useRealTimers()
})

describe('nextFullHourRange', () => {
  it('starts at the next full local hour and runs one hour', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 0, 7, 9, 41))

    expect(nextFullHourRange()).toEqual({
      startAt: new Date(2026, 0, 7, 10, 0).toISOString(),
      endAt: new Date(2026, 0, 7, 11, 0).toISOString(),
    })
    vi.useRealTimers()
  })
})

describe('nextFullHourRange late at night', () => {
  it('never crosses midnight: 23:xx starts at 23:00 and ends at 23:59 the same day', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 0, 7, 22, 41))

    const range = nextFullHourRange()
    expect(range.startAt).toBe(new Date(2026, 0, 7, 23, 0).toISOString())
    expect(range.endAt).toBe(new Date(2026, 0, 7, 23, 59).toISOString())
    vi.useRealTimers()
  })
})

describe('newHabitDefaults', () => {
  it('seeds tracking on and a weekly rule on the start day', () => {
    vi.useFakeTimers()
    // Wednesday Jan 7 2026, 21:30 local → next hour 22:00 Wednesday.
    vi.setSystemTime(new Date(2026, 0, 7, 21, 30))

    expect(newHabitDefaults()).toEqual({
      startAt: new Date(2026, 0, 7, 22, 0).toISOString(),
      endAt: new Date(2026, 0, 7, 23, 0).toISOString(),
      allDay: false,
      tracked: true,
      recurrence: { freq: 'weekly', weekdays: [3] },
    })
    vi.useRealTimers()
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
      until: new Date(2026, 2, 31, 23, 59, 59, 999),
    })
    expect(input).not.toHaveProperty('activityId')
  })

  it('defaults tracking off and until to null', () => {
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
      tracked: false,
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
    expect(editTimeFields({ ...untouched, fixed: true }, true)).toEqual({})
  })

  it('sends the new time when Fixed is turned off in the same save', () => {
    expect(editTimeFields({ ...untouched, fixed: false }, true)).toEqual({
      startAt: untouched.startAt,
      endAt: untouched.endAt,
      allDay: false,
    })
  })

  it('sends the time for an event that was not fixed, even when it is being fixed', () => {
    expect(editTimeFields({ ...untouched, fixed: true }, false)).toEqual({
      startAt: untouched.startAt,
      endAt: untouched.endAt,
      allDay: false,
    })
  })

  it('falls back to null times and not-all-day when the submit has none', () => {
    expect(editTimeFields({ title: 'x' }, false)).toEqual({
      startAt: null,
      endAt: null,
      allDay: false,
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
