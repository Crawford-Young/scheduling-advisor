import { describe, it, expect } from 'vitest'
import { shiftSeriesRule, type SeriesRule } from '@/lib/series-rule-shift'

// "All in series" (cybond-specs#26 part 2) moves every upcoming occurrence by
// one wall-clock shift in the series' zone; the rule must move with them, or
// occurrences generated later come back at the old time, length and day.

const HOUR_S = 3600
const DAY_S = 24 * HOUR_S
const MINUTE_S = 60
const NEW_YORK = 'America/New_York'

function rule(overrides: Partial<SeriesRule> = {}): SeriesRule {
  return {
    freq: 'weekly',
    weekdays: [2],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    // Tuesday 10:00 for an hour.
    startMinutes: 600,
    durationMin: 60,
    timeZone: NEW_YORK,
    until: null,
    ...overrides,
  }
}

// The edited occurrence's new start; only monthly/yearly rules read it.
const NEW_START = new Date('2027-03-17T15:00:00.000Z')

describe('shiftSeriesRule — time of day and length', () => {
  it('moves the start by the shift and takes the new length, keeping the days', () => {
    expect(
      shiftSeriesRule(rule(), {
        shiftSeconds: HOUR_S,
        lengthSeconds: 1.5 * HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 660, durationMin: 90 })
  })

  it('moves the start earlier within the day', () => {
    expect(
      shiftSeriesRule(rule(), {
        shiftSeconds: -2 * HOUR_S - 30 * MINUTE_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 450, durationMin: 60 })
  })

  it('rounds a shift and a length to whole minutes, never to a zero length', () => {
    expect(
      shiftSeriesRule(rule(), { shiftSeconds: 89, lengthSeconds: 20, newStart: NEW_START }),
    ).toEqual({ startMinutes: 601, durationMin: 1 })
  })
})

describe('shiftSeriesRule — weekly days', () => {
  it('moves each weekday by the day the shift crosses', () => {
    expect(
      shiftSeriesRule(rule({ weekdays: [1, 2, 4] }), {
        shiftSeconds: DAY_S + HOUR_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 660, durationMin: 60, weekdays: [2, 3, 5] })
  })

  it('wraps Saturday to Sunday and keeps the days sorted', () => {
    expect(
      shiftSeriesRule(rule({ weekdays: [3, 6] }), {
        shiftSeconds: DAY_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 600, durationMin: 60, weekdays: [0, 4] })
  })

  it('wraps Sunday back to Saturday on a move a day earlier', () => {
    expect(
      shiftSeriesRule(rule({ weekdays: [0, 3] }), {
        shiftSeconds: -DAY_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 600, durationMin: 60, weekdays: [2, 6] })
  })

  it('counts a time move past midnight as the next day', () => {
    // 22:00 + 3h = 01:00 the next day.
    expect(
      shiftSeriesRule(rule({ startMinutes: 22 * 60 }), {
        shiftSeconds: 3 * HOUR_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 60, durationMin: 60, weekdays: [3] })
  })

  it('counts a time move before midnight as the day before', () => {
    // 01:00 - 2h = 23:00 the day before.
    expect(
      shiftSeriesRule(rule({ startMinutes: 60 }), {
        shiftSeconds: -2 * HOUR_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 23 * 60, durationMin: 60, weekdays: [1] })
  })

  it('leaves the days alone on a whole-week move', () => {
    expect(
      shiftSeriesRule(rule(), {
        shiftSeconds: 7 * DAY_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 600, durationMin: 60, weekdays: [2] })
  })
})

describe('shiftSeriesRule — until', () => {
  it('moves the end date by the same days, at the same wall-clock time across DST', () => {
    // Ends Saturday 2027-03-13 23:59:59.999 EST; a day later is Sunday 23:59:59.999 EDT.
    const until = new Date('2027-03-14T04:59:59.999Z')
    expect(
      shiftSeriesRule(rule({ weekdays: [6], until }), {
        shiftSeconds: DAY_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({
      startMinutes: 600,
      durationMin: 60,
      weekdays: [0],
      until: new Date('2027-03-15T03:59:59.999Z'),
    })
  })

  it('reads the end date in UTC when the series has no zone', () => {
    const until = new Date('2027-03-13T23:59:59.999Z')
    expect(
      shiftSeriesRule(rule({ timeZone: null, until }), {
        shiftSeconds: -2 * DAY_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toMatchObject({ weekdays: [0], until: new Date('2027-03-11T23:59:59.999Z') })
  })

  it('keeps the end date on a move within the day', () => {
    const until = new Date('2027-03-14T04:59:59.999Z')
    expect(
      shiftSeriesRule(rule({ until }), {
        shiftSeconds: HOUR_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 660, durationMin: 60 })
  })
})

describe('shiftSeriesRule — other frequencies', () => {
  it('changes only the time of a daily rule', () => {
    expect(
      shiftSeriesRule(rule({ freq: 'daily', weekdays: null }), {
        shiftSeconds: DAY_S + HOUR_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 660, durationMin: 60 })
  })

  // NEW_START is Wednesday 2027-03-17 11:00 EDT: the third Wednesday of March.
  const monthly = { freq: 'monthly' as const, weekdays: null }

  it("puts a monthly day-of-month rule on the moved occurrence's day in the series' zone", () => {
    expect(
      shiftSeriesRule(rule({ ...monthly, dayOfMonth: 16 }), {
        shiftSeconds: DAY_S + HOUR_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 660, durationMin: 60, dayOfMonth: 17 })
  })

  it("puts a monthly nth-weekday rule on the moved occurrence's weekday and week", () => {
    expect(
      shiftSeriesRule(rule({ ...monthly, nthOrdinal: 3, nthWeekday: 2 }), {
        shiftSeconds: DAY_S + HOUR_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 660, durationMin: 60, nthOrdinal: 3, nthWeekday: 3 })
  })

  it('keeps a "last" monthly rule the last one', () => {
    expect(
      shiftSeriesRule(rule({ ...monthly, nthOrdinal: -1, nthWeekday: 2 }), {
        shiftSeconds: DAY_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toMatchObject({ nthOrdinal: -1, nthWeekday: 3 })
  })

  it('makes a fifth weekday the last one', () => {
    // Wednesday 2027-03-31 is the fifth (and last) Wednesday of March.
    expect(
      shiftSeriesRule(rule({ ...monthly, nthOrdinal: 4, nthWeekday: 2 }), {
        shiftSeconds: DAY_S,
        lengthSeconds: HOUR_S,
        newStart: new Date('2027-03-31T14:00:00.000Z'),
      }),
    ).toMatchObject({ nthOrdinal: -1, nthWeekday: 3 })
  })

  it("puts a yearly rule on the moved occurrence's month and day", () => {
    expect(
      shiftSeriesRule(rule({ freq: 'yearly', weekdays: null, month: 2, dayOfMonth: 28 }), {
        shiftSeconds: 17 * DAY_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 600, durationMin: 60, month: 3, dayOfMonth: 17 })
  })

  it('leaves a monthly or yearly date alone on a move within the day', () => {
    expect(
      shiftSeriesRule(rule({ freq: 'yearly', weekdays: null, month: 2, dayOfMonth: 28 }), {
        shiftSeconds: HOUR_S,
        lengthSeconds: HOUR_S,
        newStart: NEW_START,
      }),
    ).toEqual({ startMinutes: 660, durationMin: 60 })
  })
})
