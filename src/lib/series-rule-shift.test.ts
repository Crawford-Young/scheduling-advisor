import { describe, it, expect } from 'vitest'
import {
  shiftSeriesRule,
  shiftVariantRule,
  type SeriesRule,
  type VariantRule,
} from '@/lib/series-rule-shift'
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
    expect(
      shiftSeriesRule(rule(), { shiftSeconds: HOUR_S, lengthSeconds: 1.5 * HOUR_S }, false),
    ).toEqual({
      startMinutes: 660,
      durationMin: 90,
    })
  })

  it('keeps the rule length when told every row keeps its own', () => {
    expect(
      shiftSeriesRule(rule(), { shiftSeconds: HOUR_S, lengthSeconds: 1.5 * HOUR_S }, true),
    ).toEqual({ startMinutes: 660, durationMin: 60 })
  })

  it('moves the start earlier within the day', () => {
    expect(
      shiftSeriesRule(
        rule(),
        {
          shiftSeconds: -2 * HOUR_S - 30 * MINUTE_S,
          lengthSeconds: HOUR_S,
        },
        false,
      ),
    ).toEqual({ startMinutes: 450, durationMin: 60 })
  })

  it('rounds a shift and a length to whole minutes, never to a zero length', () => {
    expect(shiftSeriesRule(rule(), { shiftSeconds: 89, lengthSeconds: 20 }, false)).toEqual({
      startMinutes: 601,
      durationMin: 1,
    })
  })
})

describe('shiftSeriesRule — weekly days', () => {
  it('leaves a weekly rule with no weekdays without days when the shift crosses a day', () => {
    expect(
      shiftSeriesRule(
        rule({ weekdays: null }),
        { shiftSeconds: DAY_S, lengthSeconds: HOUR_S },
        false,
      ),
    ).toEqual({ startMinutes: 600, durationMin: 60 })
  })

  it('moves each weekday by the day the shift crosses', () => {
    expect(
      shiftSeriesRule(
        rule({ weekdays: [1, 2, 4] }),
        {
          shiftSeconds: DAY_S + HOUR_S,
          lengthSeconds: HOUR_S,
        },
        false,
      ),
    ).toEqual({ startMinutes: 660, durationMin: 60, weekdays: [2, 3, 5] })
  })

  it('wraps Saturday to Sunday and keeps the days sorted', () => {
    expect(
      shiftSeriesRule(
        rule({ weekdays: [3, 6] }),
        { shiftSeconds: DAY_S, lengthSeconds: HOUR_S },
        false,
      ),
    ).toEqual({ startMinutes: 600, durationMin: 60, weekdays: [0, 4] })
  })

  it('wraps Sunday back to Saturday on a move a day earlier', () => {
    expect(
      shiftSeriesRule(
        rule({ weekdays: [0, 3] }),
        { shiftSeconds: -DAY_S, lengthSeconds: HOUR_S },
        false,
      ),
    ).toEqual({ startMinutes: 600, durationMin: 60, weekdays: [2, 6] })
  })

  it('counts a time move past midnight as the next day', () => {
    // 22:00 + 3h = 01:00 the next day.
    expect(
      shiftSeriesRule(
        rule({ startMinutes: 22 * 60 }),
        {
          shiftSeconds: 3 * HOUR_S,
          lengthSeconds: HOUR_S,
        },
        false,
      ),
    ).toEqual({ startMinutes: 60, durationMin: 60, weekdays: [3] })
  })

  it('counts a time move before midnight as the day before', () => {
    // 01:00 - 2h = 23:00 the day before.
    expect(
      shiftSeriesRule(
        rule({ startMinutes: 60 }),
        {
          shiftSeconds: -2 * HOUR_S,
          lengthSeconds: HOUR_S,
        },
        false,
      ),
    ).toEqual({ startMinutes: 23 * 60, durationMin: 60, weekdays: [1] })
  })

  it('leaves the days alone on a whole-week move', () => {
    expect(
      shiftSeriesRule(rule(), { shiftSeconds: 7 * DAY_S, lengthSeconds: HOUR_S }, false),
    ).toEqual({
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
      shiftSeriesRule(
        rule({ weekdays: [6], until }),
        {
          shiftSeconds: DAY_S,
          lengthSeconds: HOUR_S,
        },
        false,
      ),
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
      shiftSeriesRule(
        rule({ timeZone: null, until }),
        {
          shiftSeconds: -2 * DAY_S,
          lengthSeconds: HOUR_S,
        },
        false,
      ),
    ).toMatchObject({ weekdays: [0], until: new Date('2027-03-11T23:59:59.999Z') })
  })

  it('keeps a moved end of day on its own day when a spring-forward gap ends that day', () => {
    // Nuuk skips Saturday 2027-03-27 23:00-24:00 (UTC-2 → UTC-1 at 01:00Z).
    // Friday 23:59:59.999 moved a day names no instant; it must stay on
    // Saturday (22:59:59.999 UTC-2), never admit Sunday 00:00 (01:00Z).
    const until = new Date('2027-03-27T01:59:59.999Z')
    expect(
      shiftSeriesRule(
        rule({ weekdays: [5], timeZone: 'America/Nuuk', until }),
        {
          shiftSeconds: DAY_S,
          lengthSeconds: HOUR_S,
        },
        false,
      ),
    ).toMatchObject({ weekdays: [6], until: new Date('2027-03-28T00:59:59.999Z') })
  })

  it('keeps the end date on a move within the day', () => {
    const until = new Date('2027-03-14T04:59:59.999Z')
    expect(
      shiftSeriesRule(rule({ until }), { shiftSeconds: HOUR_S, lengthSeconds: HOUR_S }, false),
    ).toEqual({ startMinutes: 660, durationMin: 60 })
  })
})

describe('shiftSeriesRule — daily', () => {
  it('changes only the time of a daily rule', () => {
    expect(
      shiftSeriesRule(
        rule({ freq: 'daily', weekdays: null }),
        {
          shiftSeconds: DAY_S + HOUR_S,
          lengthSeconds: HOUR_S,
        },
        false,
      ),
    ).toEqual({ startMinutes: 660, durationMin: 60 })
  })
})

// A monthly or yearly rule cannot follow a move to another day: the nth
// ordinal, month-length clamps and leap years make any moved rule disagree
// with the moved occurrences, so the shift says it cannot be expressed.
describe('shiftSeriesRule — monthly and yearly', () => {
  const MONTHLY_DAY = { freq: 'monthly' as const, weekdays: null, dayOfMonth: 31 }
  const MONTHLY_NTH = { freq: 'monthly' as const, weekdays: null, nthOrdinal: 2, nthWeekday: 2 }
  const YEARLY = { freq: 'yearly' as const, weekdays: null, month: 2, dayOfMonth: 29 }

  it.each([
    ['a monthly day of month a day later', MONTHLY_DAY, DAY_S],
    ['a monthly nth weekday a day earlier', MONTHLY_NTH, -DAY_S],
    ['a yearly date a week later', YEARLY, 7 * DAY_S],
  ])('cannot move %s', (_, fields, shiftSeconds) => {
    expect(shiftSeriesRule(rule(fields), { shiftSeconds, lengthSeconds: HOUR_S }, false)).toBeNull()
  })

  it('cannot move one past midnight by its time alone', () => {
    // 22:00 + 3h = 01:00 the next day.
    expect(
      shiftSeriesRule(
        rule({ ...MONTHLY_DAY, startMinutes: 22 * 60 }),
        {
          shiftSeconds: 3 * HOUR_S,
          lengthSeconds: HOUR_S,
        },
        false,
      ),
    ).toBeNull()
  })

  it.each([
    ['monthly', MONTHLY_NTH],
    ['yearly', YEARLY],
  ])('moves a %s rule within the day, leaving its days alone', (_, fields) => {
    expect(
      shiftSeriesRule(rule(fields), { shiftSeconds: HOUR_S, lengthSeconds: 2 * HOUR_S }, false),
    ).toEqual({ startMinutes: 660, durationMin: 120 })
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
    slots: [],
    dayVariants: [],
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
      ...shiftSeriesRule(stored, { shiftSeconds, lengthSeconds: HOUR_S }, false),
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

// cybond-specs#46: a series with day variants moves its variants' times with
// it, and never to another day (each weekday's rows would land on another
// weekday's variant).
describe('shiftVariantRule — day variants', () => {
  const MONDAY = 1
  const WEDNESDAY = 3
  /** Monday and Wednesday at 10:00; Monday at 09:00 for 45 minutes, named Legs. */
  function variantRule(overrides: Partial<VariantRule> = {}): VariantRule {
    return {
      ...rule({ weekdays: [MONDAY, WEDNESDAY] }),
      dayVariants: [{ weekday: MONDAY, title: 'Legs', startMinutes: 540, durationMin: 45 }],
      slots: [],
      ...overrides,
    }
  }

  it('moves the series and every variant start by the shift, keeping lengths on a plain move', () => {
    expect(
      shiftVariantRule(variantRule(), { shiftSeconds: HOUR_S, lengthSeconds: HOUR_S }, true),
    ).toEqual({
      startMinutes: 660,
      durationMin: 60,
      slots: [],
      dayVariants: [{ weekday: MONDAY, title: 'Legs', startMinutes: 600, durationMin: 45 }],
    })
  })

  it('keeps the series length on a plain move edited from a variant day', () => {
    // The edited Monday is 45 minutes long; the series' own length stays.
    expect(
      shiftVariantRule(
        variantRule(),
        { shiftSeconds: -HOUR_S, lengthSeconds: 45 * MINUTE_S },
        true,
      ),
    ).toEqual({
      startMinutes: 540,
      durationMin: 60,
      slots: [],
      dayVariants: [{ weekday: MONDAY, title: 'Legs', startMinutes: 480, durationMin: 45 }],
    })
  })

  it('takes the new length and clears every variant length on a length change', () => {
    expect(
      shiftVariantRule(
        variantRule({
          dayVariants: [
            { weekday: MONDAY, title: 'Legs', startMinutes: 540, durationMin: 45 },
            { weekday: WEDNESDAY, durationMin: 90 },
          ],
        }),
        { shiftSeconds: 0, lengthSeconds: 1.5 * HOUR_S },
        false,
      ),
    ).toEqual({
      startMinutes: 600,
      durationMin: 90,
      slots: [],
      // A variant left naming only its weekday overrides nothing: it goes.
      dayVariants: [{ weekday: MONDAY, title: 'Legs', startMinutes: 540 }],
    })
  })

  it('leaves a variant with no start of its own where it was', () => {
    expect(
      shiftVariantRule(
        variantRule({ dayVariants: [{ weekday: MONDAY, title: 'Legs' }] }),
        { shiftSeconds: 30 * MINUTE_S, lengthSeconds: HOUR_S },
        true,
      ),
    ).toEqual({
      startMinutes: 630,
      durationMin: 60,
      slots: [],
      dayVariants: [{ weekday: MONDAY, title: 'Legs' }],
    })
  })

  it('refuses a move that takes the series start to another day', () => {
    expect(
      shiftVariantRule(
        variantRule({ startMinutes: 1380 }),
        { shiftSeconds: HOUR_S, lengthSeconds: HOUR_S },
        true,
      ),
    ).toBeNull()
    expect(
      shiftVariantRule(variantRule(), { shiftSeconds: -11 * HOUR_S, lengthSeconds: HOUR_S }, true),
    ).toBeNull()
    expect(
      shiftVariantRule(
        variantRule({ freq: 'daily', weekdays: null }),
        {
          shiftSeconds: DAY_S,
          lengthSeconds: HOUR_S,
        },
        true,
      ),
    ).toBeNull()
  })

  it('does not let an unused series start block a shift when every weekday has its own start', () => {
    const covered = variantRule({
      startMinutes: 1380,
      dayVariants: [
        { weekday: MONDAY, startMinutes: 540 },
        { weekday: WEDNESDAY, startMinutes: 600 },
      ],
    })
    // The series' 23:00 would cross midnight, but no row reads it: it clamps
    // to the last minute of the day, which stays a valid fallback.
    expect(
      shiftVariantRule(covered, { shiftSeconds: HOUR_S, lengthSeconds: HOUR_S }, true),
    ).toEqual({
      startMinutes: 1439,
      durationMin: 60,
      slots: [],
      dayVariants: [
        { weekday: MONDAY, startMinutes: 600 },
        { weekday: WEDNESDAY, startMinutes: 660 },
      ],
    })
    const early = variantRule({
      startMinutes: 30,
      dayVariants: [
        { weekday: MONDAY, startMinutes: 540 },
        { weekday: WEDNESDAY, startMinutes: 600 },
      ],
    })
    expect(
      shiftVariantRule(early, { shiftSeconds: -HOUR_S, lengthSeconds: HOUR_S }, true)?.startMinutes,
    ).toBe(0)
  })

  it('still reads the series start when a rule weekday has no start of its own', () => {
    const open = variantRule({
      startMinutes: 1380,
      dayVariants: [{ weekday: MONDAY, startMinutes: 540 }],
    })
    expect(shiftVariantRule(open, { shiftSeconds: HOUR_S, lengthSeconds: HOUR_S }, true)).toBeNull()
    const daily = variantRule({
      freq: 'daily',
      weekdays: null,
      startMinutes: 1380,
      dayVariants: [{ weekday: MONDAY, startMinutes: 540 }],
    })
    expect(
      shiftVariantRule(daily, { shiftSeconds: HOUR_S, lengthSeconds: HOUR_S }, true),
    ).toBeNull()
  })

  it('refuses a move that takes a variant start to another day, on either side', () => {
    const late = variantRule({ dayVariants: [{ weekday: MONDAY, startMinutes: 1410 }] })
    expect(shiftVariantRule(late, { shiftSeconds: HOUR_S, lengthSeconds: HOUR_S }, true)).toBeNull()
    const early = variantRule({ dayVariants: [{ weekday: MONDAY, startMinutes: 30 }] })
    expect(
      shiftVariantRule(early, { shiftSeconds: -HOUR_S, lengthSeconds: HOUR_S }, false),
    ).toBeNull()
  })

  it('moves a variant to the last and first minute of its day', () => {
    const late = variantRule({ dayVariants: [{ weekday: MONDAY, startMinutes: 1379 }] })
    expect(
      shiftVariantRule(late, { shiftSeconds: HOUR_S, lengthSeconds: HOUR_S }, true)?.dayVariants,
    ).toEqual([{ weekday: MONDAY, startMinutes: 1439 }])
    const early = variantRule({ dayVariants: [{ weekday: MONDAY, startMinutes: 60 }] })
    expect(
      shiftVariantRule(early, { shiftSeconds: -HOUR_S, lengthSeconds: HOUR_S }, true)?.dayVariants,
    ).toEqual([{ weekday: MONDAY, startMinutes: 0 }])
  })
})

// cybond-specs#58: a series with several times a day moves every one of them.
describe('shiftVariantRule: several times a day', () => {
  const MONDAY = 1
  const WEDNESDAY = 3
  /** Monday and Wednesday at 10:00 and at 18:00 for 30 minutes, the later one 18:30 on Monday. */
  function slotRule(overrides: Partial<VariantRule> = {}): VariantRule {
    return {
      ...rule({ weekdays: [MONDAY, WEDNESDAY] }),
      slots: [{ slot: 1, startMinutes: 1080, durationMin: 30, title: 'Evening' }],
      dayVariants: [{ weekday: MONDAY, slot: 1, startMinutes: 1110, durationMin: 45 }],
      ...overrides,
    }
  }

  it('moves every time and every variant by the shift, each keeping its length', () => {
    expect(
      shiftVariantRule(slotRule(), { shiftSeconds: HOUR_S, lengthSeconds: HOUR_S }, true),
    ).toEqual({
      startMinutes: 660,
      durationMin: 60,
      slots: [{ slot: 1, startMinutes: 1140, durationMin: 30, title: 'Evening' }],
      dayVariants: [{ weekday: MONDAY, slot: 1, startMinutes: 1170, durationMin: 45 }],
    })
  })

  it('gives every time a new length, and keeps a variant that still names its start', () => {
    expect(
      shiftVariantRule(slotRule(), { shiftSeconds: 0, lengthSeconds: 1.5 * HOUR_S }, false),
    ).toEqual({
      startMinutes: 600,
      durationMin: 90,
      slots: [{ slot: 1, startMinutes: 1080, durationMin: 90, title: 'Evening' }],
      dayVariants: [{ weekday: MONDAY, slot: 1, startMinutes: 1110 }],
    })
  })

  it('drops a variant a new length leaves with only its weekday and slot', () => {
    const dayVariants = [{ weekday: MONDAY, slot: 1, durationMin: 45 }]
    const shifted = shiftVariantRule(
      slotRule({ dayVariants }),
      { shiftSeconds: 0, lengthSeconds: 1.5 * HOUR_S },
      false,
    )
    expect(shifted?.dayVariants).toEqual([])
  })

  it('refuses a move that takes any time past midnight, though the series’ own stays', () => {
    const late = [{ slot: 1, startMinutes: 1410, durationMin: 20 }]
    expect(
      shiftVariantRule(
        slotRule({ slots: late, dayVariants: [] }),
        { shiftSeconds: HOUR_S, lengthSeconds: HOUR_S },
        true,
      ),
    ).toBeNull()
  })
})
