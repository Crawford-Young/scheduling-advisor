import { describe, it, expect } from 'vitest'
import { shiftSeriesRule, type SeriesRule } from '@/lib/series-rule-shift'
import { generateSeriesSeeds, type GenerationSeries } from '@/lib/series-generation'

// "All in series" (cybond-specs#26 part 2) moves every upcoming occurrence by
// one wall-clock shift in the series' zone; the rule must move with them, or
// occurrences generated later come back at the old time, length and day.

const HOUR_S = 3600
const DAY_S = 24 * HOUR_S
const MINUTE_S = 60
const MS_PER_SECOND = 1000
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

describe('shiftSeriesRule — time of day and length', () => {
  it('moves the start by the shift and takes the new length, keeping the days', () => {
    expect(shiftSeriesRule(rule(), { shiftSeconds: HOUR_S, lengthSeconds: 1.5 * HOUR_S })).toEqual({
      startMinutes: 660,
      durationMin: 90,
    })
  })

  it('moves the start earlier within the day', () => {
    expect(
      shiftSeriesRule(rule(), {
        shiftSeconds: -2 * HOUR_S - 30 * MINUTE_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 450, durationMin: 60 })
  })

  it('rounds a shift and a length to whole minutes, never to a zero length', () => {
    expect(shiftSeriesRule(rule(), { shiftSeconds: 89, lengthSeconds: 20 })).toEqual({
      startMinutes: 601,
      durationMin: 1,
    })
  })
})

describe('shiftSeriesRule — weekly days', () => {
  it('moves each weekday by the day the shift crosses', () => {
    expect(
      shiftSeriesRule(rule({ weekdays: [1, 2, 4] }), {
        shiftSeconds: DAY_S + HOUR_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 660, durationMin: 60, weekdays: [2, 3, 5] })
  })

  it('wraps Saturday to Sunday and keeps the days sorted', () => {
    expect(
      shiftSeriesRule(rule({ weekdays: [3, 6] }), { shiftSeconds: DAY_S, lengthSeconds: HOUR_S }),
    ).toEqual({ startMinutes: 600, durationMin: 60, weekdays: [0, 4] })
  })

  it('wraps Sunday back to Saturday on a move a day earlier', () => {
    expect(
      shiftSeriesRule(rule({ weekdays: [0, 3] }), { shiftSeconds: -DAY_S, lengthSeconds: HOUR_S }),
    ).toEqual({ startMinutes: 600, durationMin: 60, weekdays: [2, 6] })
  })

  it('counts a time move past midnight as the next day', () => {
    // 22:00 + 3h = 01:00 the next day.
    expect(
      shiftSeriesRule(rule({ startMinutes: 22 * 60 }), {
        shiftSeconds: 3 * HOUR_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 60, durationMin: 60, weekdays: [3] })
  })

  it('counts a time move before midnight as the day before', () => {
    // 01:00 - 2h = 23:00 the day before.
    expect(
      shiftSeriesRule(rule({ startMinutes: 60 }), {
        shiftSeconds: -2 * HOUR_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 23 * 60, durationMin: 60, weekdays: [1] })
  })

  it('leaves the days alone on a whole-week move', () => {
    expect(shiftSeriesRule(rule(), { shiftSeconds: 7 * DAY_S, lengthSeconds: HOUR_S })).toEqual({
      startMinutes: 600,
      durationMin: 60,
      weekdays: [2],
    })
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
      }),
    ).toMatchObject({ weekdays: [0], until: new Date('2027-03-11T23:59:59.999Z') })
  })

  it('keeps the end date on a move within the day', () => {
    const until = new Date('2027-03-14T04:59:59.999Z')
    expect(
      shiftSeriesRule(rule({ until }), { shiftSeconds: HOUR_S, lengthSeconds: HOUR_S }),
    ).toEqual({ startMinutes: 660, durationMin: 60 })
  })
})

describe('shiftSeriesRule — daily', () => {
  it('changes only the time of a daily rule', () => {
    expect(
      shiftSeriesRule(rule({ freq: 'daily', weekdays: null }), {
        shiftSeconds: DAY_S + HOUR_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 660, durationMin: 60 })
  })
})

// Monthly and yearly rules move from the STORED rule by the whole days the
// shift crosses — never from the edited occurrence's own date, which says
// nothing about the rule (a 31st clamped to Feb 28, a 2nd Tuesday that is
// also the 14th).
describe('shiftSeriesRule — monthly nth weekday', () => {
  const monthly = { freq: 'monthly' as const, weekdays: null }

  // The patch never writes the ordinal: the stored one stays.
  it('keeps the ordinal and moves only the weekday', () => {
    // "2nd Tuesday" a day later is "2nd Wednesday", whatever date it was edited on.
    expect(
      shiftSeriesRule(rule({ ...monthly, nthOrdinal: 2, nthWeekday: 2 }), {
        shiftSeconds: DAY_S + HOUR_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 660, durationMin: 60, nthWeekday: 3 })
  })

  it('keeps a "last" rule the last one, wrapping Saturday to Sunday', () => {
    expect(
      shiftSeriesRule(rule({ ...monthly, nthOrdinal: -1, nthWeekday: 6 }), {
        shiftSeconds: DAY_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 600, durationMin: 60, nthWeekday: 0 })
  })

  it('keeps a 4th weekday the 4th, wrapping Sunday back to Saturday', () => {
    expect(
      shiftSeriesRule(rule({ ...monthly, nthOrdinal: 4, nthWeekday: 0 }), {
        shiftSeconds: -DAY_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 600, durationMin: 60, nthWeekday: 6 })
  })

  it('moves the weekday by a multi-day shift modulo the week', () => {
    expect(
      shiftSeriesRule(rule({ ...monthly, nthOrdinal: 3, nthWeekday: 1 }), {
        shiftSeconds: 9 * DAY_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 600, durationMin: 60, nthWeekday: 3 })
  })
})

describe('shiftSeriesRule — monthly day of month', () => {
  const monthly = { freq: 'monthly' as const, weekdays: null }

  it('moves the stored day of month by the days, not to the edited date', () => {
    // A 31st edited on Feb 28 (clamped) and moved a day earlier is the 30th.
    expect(
      shiftSeriesRule(rule({ ...monthly, dayOfMonth: 31 }), {
        shiftSeconds: -DAY_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 600, durationMin: 60, dayOfMonth: 30 })
  })

  it('clamps a day moved past the 31st to the 31st', () => {
    expect(
      shiftSeriesRule(rule({ ...monthly, dayOfMonth: 30 }), {
        shiftSeconds: 3 * DAY_S,
        lengthSeconds: HOUR_S,
      }),
    ).toMatchObject({ dayOfMonth: 31 })
  })

  it('clamps a day moved before the 1st to the 1st', () => {
    expect(
      shiftSeriesRule(rule({ ...monthly, dayOfMonth: 2 }), {
        shiftSeconds: -3 * DAY_S,
        lengthSeconds: HOUR_S,
      }),
    ).toMatchObject({ dayOfMonth: 1 })
  })
})

describe('shiftSeriesRule — yearly', () => {
  const yearly = { freq: 'yearly' as const, weekdays: null }

  it('moves the stored month and day by the days as a calendar date', () => {
    expect(
      shiftSeriesRule(rule({ ...yearly, month: 2, dayOfMonth: 28 }), {
        shiftSeconds: 17 * DAY_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 600, durationMin: 60, month: 3, dayOfMonth: 17 })
  })

  it('rolls Dec 31 a day later into Jan 1', () => {
    expect(
      shiftSeriesRule(rule({ ...yearly, month: 12, dayOfMonth: 31 }), {
        shiftSeconds: DAY_S,
        lengthSeconds: HOUR_S,
      }),
    ).toMatchObject({ month: 1, dayOfMonth: 1 })
  })

  it('reads a day past the month (Feb 29) as its last day, as generation does', () => {
    // Generation clamps Feb 29 to Feb 28 in three years of four; a day later is Mar 1.
    expect(
      shiftSeriesRule(rule({ ...yearly, month: 2, dayOfMonth: 29 }), {
        shiftSeconds: DAY_S,
        lengthSeconds: HOUR_S,
      }),
    ).toMatchObject({ month: 3, dayOfMonth: 1 })
  })

  it('leaves a monthly or yearly date alone on a move within the day', () => {
    expect(
      shiftSeriesRule(rule({ ...yearly, month: 2, dayOfMonth: 28 }), {
        shiftSeconds: HOUR_S,
        lengthSeconds: HOUR_S,
      }),
    ).toEqual({ startMinutes: 660, durationMin: 60 })
  })
})

// The moved rule AND the moved high-water mark (updateSeriesOccurrences shifts
// `generatedThrough` by the same wall-clock shift in SQL) must regenerate
// exactly the slots the moved occurrences left off at — at the window edge too.
describe('shiftSeriesRule — regenerating after the move', () => {
  const FILL = {
    title: 'Run',
    description: null,
    location: null,
    color: null,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null,
    fixed: false,
    remindMinutesBefore: null,
    details: [],
  } as const

  function slots(from: string, days: number, hourUtc: number): number[] {
    const first = new Date(from).getTime() + hourUtc * HOUR_S * MS_PER_SECOND
    return Array.from({ length: days }, (_, i) => first + i * DAY_S * MS_PER_SECOND)
  }

  it('leaves no gap after a daily series moves an hour earlier near its mark', () => {
    // Daily 09:00 UTC, generated through 2027-03-02 08:30: the occurrences run
    // Feb 25 – Mar 1 at 09:00, and Mar 2 09:00 is still to come.
    const stored = rule({ freq: 'daily', weekdays: null, startMinutes: 9 * 60, timeZone: 'UTC' })
    const mark = new Date('2027-03-02T08:30:00.000Z')
    const shiftSeconds = -HOUR_S

    // "All in series" moves them all an hour earlier: Feb 25 – Mar 1 at 08:00.
    const moved = slots('2027-02-25T00:00:00.000Z', 5, 8)
    const series: GenerationSeries = {
      ...FILL,
      ...stored,
      ...shiftSeriesRule(stored, { shiftSeconds, lengthSeconds: HOUR_S }),
      // The same shift on the mark (UTC: the wall clock is the instant).
      generatedThrough: new Date(mark.getTime() + shiftSeconds * MS_PER_SECOND),
    }

    const seeds = generateSeriesSeeds({
      series,
      window: {
        from: new Date('2027-02-25T00:00:00.000Z'),
        to: new Date('2027-03-04T00:00:00.000Z'),
      },
    })

    const generated = seeds.map((s) => s.startAt.getTime())
    // The mark alone keeps the moved days from coming back twice, and Mar 2
    // 08:00 — between the new slot and the old mark — is not lost.
    expect(generated).toEqual(slots('2027-03-02T00:00:00.000Z', 2, 8))
    expect([...moved, ...generated]).toEqual(slots('2027-02-25T00:00:00.000Z', 7, 8))
  })
})
