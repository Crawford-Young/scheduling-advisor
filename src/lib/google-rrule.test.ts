import { describe, expect, it } from 'vitest'
import {
  mapGoogleRecurrence,
  providerSlotOn,
  type GoogleRecurringMaster,
  type GoogleRruleMapping,
  type MappedGoogleSeries,
  type RruleUnsupportedReason,
} from '@/lib/google-rrule'

const NY = 'America/New_York'

// 2027-01-04 is a Monday; New York is on EST (UTC-5) all January.
function master(
  recurrence: readonly string[] | null | undefined,
  overrides: Partial<GoogleRecurringMaster> = {},
): GoogleRecurringMaster {
  return {
    start: { dateTime: '2027-01-04T09:00:00-05:00', timeZone: NY },
    end: { dateTime: '2027-01-04T10:00:00-05:00', timeZone: NY },
    recurrence,
    ...overrides,
  }
}

function at(dateTime: string, timeZone: string | null = NY): GoogleRecurringMaster['start'] {
  return { dateTime, timeZone }
}

function series(mapping: GoogleRruleMapping): MappedGoogleSeries {
  if (mapping.kind !== 'series') throw new Error(`expected a series, got ${mapping.reason}`)
  return mapping.series
}

function mapped(rrule: string, overrides: Partial<GoogleRecurringMaster> = {}): MappedGoogleSeries {
  return series(mapGoogleRecurrence(master([rrule], overrides), NY))
}

function reasonOf(mapping: GoogleRruleMapping): RruleUnsupportedReason | null {
  return mapping.kind === 'unsupported' ? mapping.reason : null
}

describe('mapGoogleRecurrence: supported rules', () => {
  it('maps a daily master with its start, wall-clock length and zone', () => {
    expect(mapped('RRULE:FREQ=DAILY')).toEqual({
      rule: { freq: 'daily' },
      startsAt: new Date('2027-01-04T14:00:00Z'),
      startMinutes: 540,
      durationMin: 60,
      timeZone: NY,
      until: null,
      exdates: [],
      rdates: [],
    })
  })

  it('accepts an explicit INTERVAL=1', () => {
    expect(mapped('RRULE:FREQ=DAILY;INTERVAL=1').rule).toEqual({ freq: 'daily' })
  })

  it('maps weekly BYDAY onto Sunday-first weekdays, sorted and deduplicated', () => {
    expect(mapped('RRULE:FREQ=WEEKLY;BYDAY=FR,MO,WE,MO').rule).toEqual({
      freq: 'weekly',
      weekdays: [1, 3, 5],
    })
  })

  it('ignores WKST, which changes nothing at INTERVAL=1', () => {
    expect(mapped('RRULE:FREQ=WEEKLY;WKST=SU;BYDAY=MO').rule).toEqual({
      freq: 'weekly',
      weekdays: [1],
    })
  })

  it('reads a weekly rule with no BYDAY as the start weekday (RFC 5545 default)', () => {
    expect(mapped('RRULE:FREQ=WEEKLY').rule).toEqual({ freq: 'weekly', weekdays: [1] })
  })

  it('maps monthly by one BYMONTHDAY', () => {
    expect(mapped('RRULE:FREQ=MONTHLY;BYMONTHDAY=4').rule).toEqual({
      freq: 'monthly',
      dayOfMonth: 4,
    })
  })

  it('reads a monthly rule with no BY part as the start day of month', () => {
    expect(mapped('RRULE:FREQ=MONTHLY').rule).toEqual({ freq: 'monthly', dayOfMonth: 4 })
  })

  it('maps monthly by one ordinal weekday, 1 to 4', () => {
    expect(mapped('RRULE:FREQ=MONTHLY;BYDAY=1MO').rule).toEqual({
      freq: 'monthly',
      nthOrdinal: 1,
      nthWeekday: 1,
    })
    const second = mapped('RRULE:FREQ=MONTHLY;BYDAY=+2MO', {
      start: at('2027-01-11T09:00:00-05:00'),
      end: at('2027-01-11T10:00:00-05:00'),
    })
    expect(second.rule).toEqual({ freq: 'monthly', nthOrdinal: 2, nthWeekday: 1 })
    const fourth = mapped('RRULE:FREQ=MONTHLY;BYDAY=4MO', {
      start: at('2027-01-25T09:00:00-05:00'),
      end: at('2027-01-25T10:00:00-05:00'),
    })
    expect(fourth.rule).toEqual({ freq: 'monthly', nthOrdinal: 4, nthWeekday: 1 })
  })

  it('maps monthly on the last weekday (-1)', () => {
    // 2027-01-25 is January's last Monday.
    const last = mapped('RRULE:FREQ=MONTHLY;BYDAY=-1MO', {
      start: at('2027-01-25T09:00:00-05:00'),
      end: at('2027-01-25T10:00:00-05:00'),
    })
    expect(last.rule).toEqual({ freq: 'monthly', nthOrdinal: -1, nthWeekday: 1 })
  })

  it('maps yearly by BYMONTH plus BYMONTHDAY', () => {
    expect(mapped('RRULE:FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=4').rule).toEqual({
      freq: 'yearly',
      month: 1,
      dayOfMonth: 4,
    })
  })

  it('reads a bare yearly rule (what Google writes for "Annually") from the start date', () => {
    expect(mapped('RRULE:FREQ=YEARLY').rule).toEqual({ freq: 'yearly', month: 1, dayOfMonth: 4 })
    expect(mapped('RRULE:FREQ=YEARLY;BYMONTH=1').rule).toEqual({
      freq: 'yearly',
      month: 1,
      dayOfMonth: 4,
    })
  })

  it('reads the rule parts case-insensitively', () => {
    expect(mapped('rrule:freq=weekly;byday=mo').rule).toEqual({ freq: 'weekly', weekdays: [1] })
  })
})

describe('mapGoogleRecurrence: UNTIL and COUNT', () => {
  // RFC 5545 counts DTSTART as the first instance; a series ending before its
  // start would generate nothing, so Google's own expansion decides.
  it.each<[string, string]>([
    ['a UTC UNTIL a second before the start', '20270104T135959Z'],
    ['a floating UNTIL before the start', '20270104T085959'],
    ['a date UNTIL the day before the start', '20270103'],
  ])('falls back on %s', (_name, until) => {
    const mapping = mapGoogleRecurrence(master([`RRULE:FREQ=DAILY;UNTIL=${until}`]), NY)
    expect(reasonOf(mapping)).toBe('until-before-start')
  })

  it.each<[string, string, string]>([
    ['a UTC UNTIL at the start', '20270104T140000Z', '2027-01-04T14:00:00.000Z'],
    ['a floating UNTIL at the start', '20270104T090000', '2027-01-04T14:00:00.000Z'],
    ['a date UNTIL on the start day', '20270104', '2027-01-05T04:59:59.999Z'],
  ])('still maps %s', (_name, until, instant) => {
    expect(mapped(`RRULE:FREQ=DAILY;UNTIL=${until}`).until).toEqual(new Date(instant))
  })

  it('an all-day master with UNTIL before its start stays an all-day fallback', () => {
    const allDay = master(['RRULE:FREQ=DAILY;UNTIL=20270103'], {
      start: { date: '2027-01-04' },
      end: { date: '2027-01-05' },
    })
    expect(reasonOf(mapGoogleRecurrence(allDay, NY))).toBe('all-day')
  })

  it('keeps a UTC UNTIL as the instant it names', () => {
    expect(mapped('RRULE:FREQ=DAILY;UNTIL=20270131T235959Z').until).toEqual(
      new Date('2027-01-31T23:59:59Z'),
    )
  })

  it('reads a date UNTIL as the end of that day in the series zone (inclusive)', () => {
    expect(mapped('RRULE:FREQ=DAILY;UNTIL=20270131').until).toEqual(
      new Date('2027-02-01T04:59:59.999Z'),
    )
  })

  it('reads a floating UNTIL as wall-clock time in the series zone', () => {
    expect(mapped('RRULE:FREQ=DAILY;UNTIL=20270131T090000').until).toEqual(
      new Date('2027-01-31T14:00:00Z'),
    )
  })

  it('turns a daily COUNT into until = the end of the last occurrence day', () => {
    // Jan 4 + 9 days = Jan 13.
    expect(mapped('RRULE:FREQ=DAILY;COUNT=10').until).toEqual(new Date('2027-01-14T04:59:59.999Z'))
  })

  it('counts a weekly COUNT across the chosen weekdays from the start', () => {
    // Mon 4, Wed 6, Fri 8, Mon 11, Wed 13.
    expect(mapped('RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;COUNT=5').until).toEqual(
      new Date('2027-01-14T04:59:59.999Z'),
    )
    // Starting on a Wednesday: Wed 6, Mon 11, Wed 13.
    const midWeek = mapped('RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=3', {
      start: at('2027-01-06T09:00:00-05:00'),
      end: at('2027-01-06T10:00:00-05:00'),
    })
    expect(midWeek.until).toEqual(new Date('2027-01-14T04:59:59.999Z'))
    expect(mapped('RRULE:FREQ=WEEKLY;COUNT=1').until).toEqual(new Date('2027-01-05T04:59:59.999Z'))
  })

  it('counts a monthly day COUNT across months and years', () => {
    // The 13th occurrence of "the 4th" from 2027-01-04 is 2028-01-04.
    expect(mapped('RRULE:FREQ=MONTHLY;BYMONTHDAY=4;COUNT=13').until).toEqual(
      new Date('2028-01-05T04:59:59.999Z'),
    )
  })

  it('counts a monthly ordinal COUNT on the nth weekday of the last month', () => {
    // Last Monday of January 2027 (the 25th), then of February 2027 (the 22nd).
    const last = mapped('RRULE:FREQ=MONTHLY;BYDAY=-1MO;COUNT=2', {
      start: at('2027-01-25T09:00:00-05:00'),
      end: at('2027-01-25T10:00:00-05:00'),
    })
    expect(last.until).toEqual(new Date('2027-02-23T04:59:59.999Z'))
    // First Monday: Jan 4, Feb 1, Mar 1 2027.
    expect(mapped('RRULE:FREQ=MONTHLY;BYDAY=1MO;COUNT=3').until).toEqual(
      new Date('2027-03-02T04:59:59.999Z'),
    )
  })

  it('counts a yearly COUNT in years', () => {
    expect(mapped('RRULE:FREQ=YEARLY;COUNT=3').until).toEqual(new Date('2029-01-05T04:59:59.999Z'))
  })
})

describe('mapGoogleRecurrence: start, length and zone', () => {
  it('measures the length on the wall clock across a DST change (#294)', () => {
    // New York springs forward on 2027-03-14: 01:00 EST to 03:00 EDT is one real hour.
    const dst = mapped('RRULE:FREQ=DAILY', {
      start: at('2027-03-14T01:00:00-05:00'),
      end: at('2027-03-14T03:00:00-04:00'),
    })
    expect(dst.startMinutes).toBe(60)
    expect(dst.durationMin).toBe(120)
  })

  it('measures a length that runs past midnight', () => {
    const late = mapped('RRULE:FREQ=DAILY', {
      start: at('2027-01-04T23:30:00-05:00'),
      end: at('2027-01-05T00:15:00-05:00'),
    })
    expect(late.startMinutes).toBe(1410)
    expect(late.durationMin).toBe(45)
  })

  it('falls back to the calendar zone when the master has no TZID', () => {
    const berlin = series(
      mapGoogleRecurrence(
        master(['RRULE:FREQ=WEEKLY;BYDAY=MO'], {
          start: at('2027-01-04T15:00:00+01:00', null),
          end: { dateTime: '2027-01-04T16:30:00+01:00' },
        }),
        'Europe/Berlin',
      ),
    )
    expect(berlin.timeZone).toBe('Europe/Berlin')
    expect(berlin.startMinutes).toBe(900)
    expect(berlin.durationMin).toBe(90)
  })

  it('stores the current spelling of a renamed zone', () => {
    const kolkata = mapped('RRULE:FREQ=DAILY', {
      start: at('2027-01-04T09:00:00+05:30', 'Asia/Calcutta'),
      end: at('2027-01-04T10:00:00+05:30', 'Asia/Calcutta'),
    })
    expect(kolkata.timeZone).toBe('Asia/Kolkata')
    expect(kolkata.startMinutes).toBe(540)
  })
})

describe('mapGoogleRecurrence: EXDATE', () => {
  it('returns TZID exdates as instants, in order', () => {
    const m = series(
      mapGoogleRecurrence(
        master([
          'EXDATE;TZID=America/New_York:20270111T090000,20270118T090000',
          'RRULE:FREQ=WEEKLY;BYDAY=MO',
        ]),
        NY,
      ),
    )
    expect(m.exdates).toEqual([new Date('2027-01-11T14:00:00Z'), new Date('2027-01-18T14:00:00Z')])
  })

  it('reads UTC, floating and date exdates, across several lines', () => {
    const m = series(
      mapGoogleRecurrence(
        master([
          'RRULE:FREQ=DAILY',
          'EXDATE:20270105T140000Z',
          'EXDATE:20270106T090000',
          'EXDATE;VALUE=DATE:20270107',
        ]),
        NY,
      ),
    )
    expect(m.exdates).toEqual([
      new Date('2027-01-05T14:00:00Z'),
      new Date('2027-01-06T14:00:00Z'),
      new Date('2027-01-07T14:00:00Z'),
    ])
  })

  it('sorts exdates ascending whatever order the lines give them', () => {
    const m = series(
      mapGoogleRecurrence(
        master([
          'RRULE:FREQ=DAILY',
          'EXDATE:20270107T140000Z',
          'EXDATE:20270105T140000Z,20270106T140000Z',
        ]),
        NY,
      ),
    )
    expect(m.exdates).toEqual([
      new Date('2027-01-05T14:00:00Z'),
      new Date('2027-01-06T14:00:00Z'),
      new Date('2027-01-07T14:00:00Z'),
    ])
  })

  it('reads an exdate TZID that differs from the series zone in its own zone', () => {
    const m = series(
      mapGoogleRecurrence(master(['RRULE:FREQ=DAILY', 'EXDATE;TZID=UTC:20270105T140000']), NY),
    )
    expect(m.exdates).toEqual([new Date('2027-01-05T14:00:00Z')])
  })
})

// RFC 5545 PERIOD: a start and its end (or length).
const PERIOD = '20270120T150000Z/20270120T160000Z'

describe('mapGoogleRecurrence: RDATE', () => {
  function rdatesOf(recurrence: readonly string[], overrides = {}): Date[] {
    return [...series(mapGoogleRecurrence(master(recurrence, overrides), NY)).rdates]
  }

  // The owner's two masters (#756): a weekend series that also runs Nov 2-6
  // (the week after New York leaves DST on Nov 1), and the weekday series
  // whose evenings that week Google excludes.
  const OWNER_WEEKEND: GoogleRecurringMaster = {
    start: { dateTime: '2026-10-24T09:00:00-04:00', timeZone: NY },
    end: { dateTime: '2026-10-24T09:30:00-04:00', timeZone: NY },
    recurrence: [
      'RDATE;TZID=America/New_York:20261102T090000,20261103T090000,20261104T090000,20261105T090000,20261106T090000',
      'RRULE:FREQ=WEEKLY;BYDAY=SA,SU',
    ],
  }
  const OWNER_WEEKDAY: GoogleRecurringMaster = {
    start: { dateTime: '2026-10-23T18:00:00-04:00', timeZone: NY },
    end: { dateTime: '2026-10-23T18:30:00-04:00', timeZone: NY },
    recurrence: [
      'EXDATE;TZID=America/New_York:20261102T180000,20261103T180000,20261104T180000,20261105T180000,20261106T180000',
      'RRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR',
    ],
  }
  const nov = (day: number, hourUtc: number): Date =>
    new Date(Date.UTC(2026, 10, day, hourUtc, 0, 0))

  it("maps the owner's weekend master with its five extra weekday mornings", () => {
    expect(series(mapGoogleRecurrence(OWNER_WEEKEND, NY))).toEqual({
      rule: { freq: 'weekly', weekdays: [0, 6] },
      startsAt: new Date('2026-10-24T13:00:00Z'),
      startMinutes: 540,
      durationMin: 30,
      timeZone: NY,
      until: null,
      exdates: [],
      // 09:00 EST, after the Nov 1 change: 14:00 UTC.
      rdates: [nov(2, 14), nov(3, 14), nov(4, 14), nov(5, 14), nov(6, 14)],
    })
  })

  it("maps the owner's weekday master with its five evenings excluded and no rdates", () => {
    const m = series(mapGoogleRecurrence(OWNER_WEEKDAY, NY))
    expect(m.rule).toEqual({ freq: 'weekly', weekdays: [1, 2, 3, 4, 5] })
    expect(m.startMinutes).toBe(1080)
    expect(m.durationMin).toBe(30)
    expect(m.exdates).toEqual([nov(2, 23), nov(3, 23), nov(4, 23), nov(5, 23), nov(6, 23)])
    expect(m.rdates).toEqual([])
  })

  it('reads several RDATE lines with several values, sorted and deduplicated', () => {
    expect(
      rdatesOf([
        'RRULE:FREQ=WEEKLY;BYDAY=MO',
        'RDATE;TZID=America/New_York:20270120T150000,20270106T150000',
        'RDATE;TZID=America/New_York:20270113T150000,20270106T150000',
      ]),
    ).toEqual([
      new Date('2027-01-06T20:00:00Z'),
      new Date('2027-01-13T20:00:00Z'),
      new Date('2027-01-20T20:00:00Z'),
    ])
  })

  it('reads a UTC value as the instant it names and a floating one in the master zone', () => {
    expect(
      rdatesOf(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'RDATE:20270106T150000Z', 'RDATE:20270107T150000']),
    ).toEqual([new Date('2027-01-06T15:00:00Z'), new Date('2027-01-07T20:00:00Z')])
  })

  it('reads a TZID that differs from the master zone in its own zone', () => {
    expect(
      rdatesOf(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'RDATE;TZID=Europe/London:20270106T150000']),
    ).toEqual([new Date('2027-01-06T15:00:00Z')])
  })

  it('ignores a parameter with no value', () => {
    expect(rdatesOf(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'RDATE;X-FLAG:20270106T150000Z'])).toEqual([
      new Date('2027-01-06T15:00:00Z'),
    ])
  })

  it('accepts an explicit VALUE=DATE-TIME', () => {
    expect(
      rdatesOf(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'RDATE;VALUE=DATE-TIME:20270106T150000Z']),
    ).toEqual([new Date('2027-01-06T15:00:00Z')])
  })

  it('leaves out an RDATE that an EXDATE excludes', () => {
    expect(
      rdatesOf([
        'RRULE:FREQ=WEEKLY;BYDAY=MO',
        'RDATE:20270106T150000Z,20270107T150000Z',
        'EXDATE:20270107T150000Z',
      ]),
    ).toEqual([new Date('2027-01-06T15:00:00Z')])
  })

  it('collapses an RDATE onto the rule occurrence at the same instant (RFC 5545)', () => {
    // Monday 2027-01-11 09:00 New York is the rule's own slot.
    expect(rdatesOf(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'RDATE:20270111T140000Z'])).toEqual([])
  })

  it.each<[string, string, string]>([
    ['another time on a rule day', 'RRULE:FREQ=WEEKLY;BYDAY=MO', '20270111T150000Z'],
    ['a rule slot before the master starts', 'RRULE:FREQ=WEEKLY;BYDAY=MO', '20261228T140000Z'],
    [
      'a rule slot after UNTIL',
      'RRULE:FREQ=WEEKLY;BYDAY=MO;UNTIL=20270112T000000Z',
      '20270118T140000Z',
    ],
    ['a rule slot past COUNT', 'RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=2', '20270118T140000Z'],
    ['a rule time with seconds', 'RRULE:FREQ=WEEKLY;BYDAY=MO', '20270111T140030Z'],
  ])('keeps an RDATE on %s', (_name, rrule, value) => {
    const instant = new Date(
      `${value.slice(0, 4)}-${value.slice(4, 6)}-${value.slice(6, 8)}T${value.slice(9, 11)}:${value.slice(11, 13)}:${value.slice(13, 15)}Z`,
    )
    expect(rdatesOf([rrule, `RDATE:${value}`])).toEqual([instant])
  })

  it('lets an EXDATE remove an RDATE on its own rule slot too', () => {
    expect(
      rdatesOf(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'EXDATE:20270111T140000Z', 'RDATE:20270111T140000Z']),
    ).toEqual([])
  })

  it('places a VALUE=DATE RDATE at the series’ start time in its zone, as an EXDATE', () => {
    // Wednesday 20 January, 09:00 EST.
    expect(rdatesOf(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'RDATE;VALUE=DATE:20270120'])).toEqual([
      new Date('2027-01-20T14:00:00Z'),
    ])
  })

  it('places a bare date value beside a timed one on the same line', () => {
    // Thursday 21 January, 09:00 EST.
    expect(rdatesOf(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'RDATE:20270120T150000Z,20270121'])).toEqual([
      new Date('2027-01-20T15:00:00Z'),
      new Date('2027-01-21T14:00:00Z'),
    ])
  })

  it('places a date RDATE past a DST change at the same local time', () => {
    // Wednesday 17 March 2027 is on EDT: 09:00 is 13:00 UTC.
    expect(rdatesOf(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'RDATE;VALUE=DATE:20270317'])).toEqual([
      new Date('2027-03-17T13:00:00Z'),
    ])
  })

  it('places a date RDATE with a TZID at the start time in the series’ zone', () => {
    expect(
      rdatesOf(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'RDATE;VALUE=DATE;TZID=Asia/Tokyo:20270120']),
    ).toEqual([new Date('2027-01-20T14:00:00Z')])
  })

  it('collapses a date RDATE on a rule day onto that day’s occurrence', () => {
    expect(rdatesOf(['RRULE:FREQ=WEEKLY;BYDAY=MO', 'RDATE;VALUE=DATE:20270111'])).toEqual([])
  })

  it('reads a malformed date RDATE as malformed', () => {
    const mapped = mapGoogleRecurrence(master(['RRULE:FREQ=DAILY', 'RDATE;VALUE=DATE:2027013']), NY)
    expect(reasonOf(mapped)).toBe('malformed')
  })

  it('an all-day master with an RDATE still falls back as all-day', () => {
    const allDay = master(['RRULE:FREQ=WEEKLY', 'RDATE;VALUE=DATE:20270106'], {
      start: { date: '2027-01-04' },
      end: { date: '2027-01-05' },
    })
    expect(reasonOf(mapGoogleRecurrence(allDay, NY))).toBe('all-day')
  })

  it('a PERIOD RDATE on an all-day master is still all-day', () => {
    const allDay = master(['RRULE:FREQ=WEEKLY', `RDATE;VALUE=PERIOD:${PERIOD}`], {
      start: { date: '2027-01-04' },
      end: { date: '2027-01-05' },
    })
    expect(reasonOf(mapGoogleRecurrence(allDay, NY))).toBe('all-day')
  })
})

describe('mapGoogleRecurrence: unsupported rules fall back with a reason', () => {
  const monday25 = {
    start: at('2027-01-25T09:00:00-05:00'),
    end: at('2027-01-25T10:00:00-05:00'),
  }
  const feb29 = {
    start: at('2028-02-29T09:00:00-05:00'),
    end: at('2028-02-29T10:00:00-05:00'),
  }

  it.each<[string, readonly string[], RruleUnsupportedReason, Partial<GoogleRecurringMaster>?]>([
    ['INTERVAL > 1', ['RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO'], 'interval'],
    ['daily INTERVAL > 1', ['RRULE:FREQ=DAILY;INTERVAL=3'], 'interval'],
    ['several BYMONTHDAY values', ['RRULE:FREQ=MONTHLY;BYMONTHDAY=4,18'], 'several-month-days'],
    [
      'yearly with several days',
      ['RRULE:FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=4,5'],
      'several-month-days',
    ],
    ['BYSETPOS', ['RRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1'], 'bysetpos'],
    ['mixed ordinals', ['RRULE:FREQ=MONTHLY;BYDAY=1MO,3MO'], 'mixed-ordinals'],
    ['an ordinal mixed with a plain day', ['RRULE:FREQ=MONTHLY;BYDAY=1MO,TU'], 'mixed-ordinals'],
    ['one ordinal on several weekdays', ['RRULE:FREQ=MONTHLY;BYDAY=1MO,1WE'], 'several-weekdays'],
    ['HOURLY', ['RRULE:FREQ=HOURLY'], 'sub-daily'],
    ['MINUTELY', ['RRULE:FREQ=MINUTELY;INTERVAL=30'], 'sub-daily'],
    ['SECONDLY', ['RRULE:FREQ=SECONDLY'], 'sub-daily'],
    ['a PERIOD RDATE', ['RRULE:FREQ=DAILY', `RDATE;VALUE=PERIOD:${PERIOD}`], 'rdate-period'],
    ['EXRULE', ['RRULE:FREQ=DAILY', 'EXRULE:FREQ=WEEKLY;BYDAY=SA'], 'exrule'],
    ['no recurrence lines', [], 'no-rrule'],
    ['only an EXDATE', ['EXDATE:20270105T140000Z'], 'no-rrule'],
    ['two RRULE lines', ['RRULE:FREQ=DAILY', 'RRULE:FREQ=WEEKLY;BYDAY=MO'], 'several-rrules'],
    ['a fifth weekday', ['RRULE:FREQ=MONTHLY;BYDAY=5MO'], 'ordinal'],
    ['the second to last weekday', ['RRULE:FREQ=MONTHLY;BYDAY=-2MO'], 'ordinal', monday25],
    ['every Monday of the month', ['RRULE:FREQ=MONTHLY;BYDAY=MO'], 'ordinal'],
    ['a day past the 28th', ['RRULE:FREQ=MONTHLY;BYMONTHDAY=31'], 'month-day'],
    ['a day counted from the end', ['RRULE:FREQ=MONTHLY;BYMONTHDAY=-1'], 'month-day'],
    ['yearly on 29 February', ['RRULE:FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29'], 'month-day', feb29],
    ['yearly in several months', ['RRULE:FREQ=YEARLY;BYMONTH=1,7'], 'several-months'],
    ['yearly by ordinal weekday', ['RRULE:FREQ=YEARLY;BYMONTH=1;BYDAY=1MO'], 'rule-part'],
    ['daily with BYDAY', ['RRULE:FREQ=DAILY;BYDAY=MO,TU'], 'rule-part'],
    ['weekly with BYMONTHDAY', ['RRULE:FREQ=WEEKLY;BYMONTHDAY=4'], 'rule-part'],
    ['monthly with BYMONTH', ['RRULE:FREQ=MONTHLY;BYMONTH=1;BYMONTHDAY=4'], 'rule-part'],
    ['monthly with both day forms', ['RRULE:FREQ=MONTHLY;BYMONTHDAY=4;BYDAY=1MO'], 'rule-part'],
    ['BYHOUR', ['RRULE:FREQ=DAILY;BYHOUR=9,17'], 'rule-part'],
    ['BYWEEKNO', ['RRULE:FREQ=YEARLY;BYWEEKNO=1'], 'rule-part'],
    // RFC 5545 expands a yearly BYMONTHDAY across every month: Google makes 12 a year.
    ['yearly BYMONTHDAY without BYMONTH', ['RRULE:FREQ=YEARLY;BYMONTHDAY=4'], 'rule-part'],
    [
      'yearly BYMONTHDAY with COUNT, no BYMONTH',
      ['RRULE:FREQ=YEARLY;BYMONTHDAY=4;COUNT=3'],
      'rule-part',
    ],
    ['a weekly start off its weekdays', ['RRULE:FREQ=WEEKLY;BYDAY=TU,TH'], 'start-off-rule'],
    ['a monthly start off its day', ['RRULE:FREQ=MONTHLY;BYMONTHDAY=5'], 'start-off-rule'],
    ['a monthly start off its ordinal', ['RRULE:FREQ=MONTHLY;BYDAY=2MO'], 'start-off-rule'],
    ['a yearly start off its month', ['RRULE:FREQ=YEARLY;BYMONTH=3'], 'start-off-rule'],
    ['a yearly start off its day', ['RRULE:FREQ=YEARLY;BYMONTH=1;BYMONTHDAY=5'], 'start-off-rule'],
  ])('%s', (_name, recurrence, reason, overrides) => {
    expect(reasonOf(mapGoogleRecurrence(master(recurrence, overrides), NY))).toBe(reason)
  })

  it('a null recurrence is no rule', () => {
    expect(reasonOf(mapGoogleRecurrence(master(null), NY))).toBe('no-rrule')
    expect(reasonOf(mapGoogleRecurrence(master(undefined), NY))).toBe('no-rrule')
  })

  it('an all-day recurring master falls back: a series has no all-day form', () => {
    const allDay = master(['RRULE:FREQ=YEARLY'], {
      start: { date: '2027-01-04' },
      end: { date: '2027-01-05' },
    })
    expect(reasonOf(mapGoogleRecurrence(allDay, NY))).toBe('all-day')
  })

  it.each<[string, Partial<GoogleRecurringMaster>, string?]>([
    ['an unknown master zone', { start: at('2027-01-04T09:00:00-05:00', 'Not/AZone') }],
    ['a raw offset zone', { start: at('2027-01-04T09:00:00-05:00', '+05:00') }],
    ['an unknown calendar zone', { start: at('2027-01-04T09:00:00-05:00', null) }, 'Mars/Base'],
  ])('%s is a time-zone fallback', (_name, overrides, calendarZone = NY) => {
    expect(
      reasonOf(mapGoogleRecurrence(master(['RRULE:FREQ=DAILY'], overrides), calendarZone)),
    ).toBe('time-zone')
  })

  it.each<[string, Partial<GoogleRecurringMaster>]>([
    ['an end before the start', { end: at('2027-01-04T08:00:00-05:00') }],
    ['an end at the start', { end: at('2027-01-04T09:00:00-05:00') }],
  ])('%s is a duration fallback', (_name, overrides) => {
    expect(reasonOf(mapGoogleRecurrence(master(['RRULE:FREQ=DAILY'], overrides), NY))).toBe(
      'duration',
    )
  })

  it.each<[string, readonly string[]]>([
    ['no FREQ', ['RRULE:BYDAY=MO']],
    ['an unknown FREQ', ['RRULE:FREQ=FORTNIGHTLY']],
    ['a part with no value', ['RRULE:FREQ=DAILY;COUNT']],
    ['an INTERVAL that is not a number', ['RRULE:FREQ=DAILY;INTERVAL=x']],
    ['INTERVAL=0', ['RRULE:FREQ=DAILY;INTERVAL=0']],
    ['COUNT=0', ['RRULE:FREQ=DAILY;COUNT=0']],
    ['a COUNT that is not a number', ['RRULE:FREQ=DAILY;COUNT=ten']],
    ['an absurd COUNT', ['RRULE:FREQ=DAILY;COUNT=999999999']],
    ['COUNT with UNTIL', ['RRULE:FREQ=DAILY;COUNT=3;UNTIL=20270131T000000Z']],
    ['an unreadable UNTIL', ['RRULE:FREQ=DAILY;UNTIL=2027-01-31']],
    ['an impossible UNTIL date', ['RRULE:FREQ=DAILY;UNTIL=20271341']],
    ['an unknown weekday', ['RRULE:FREQ=WEEKLY;BYDAY=XX']],
    ['an ordinal on a weekly day', ['RRULE:FREQ=WEEKLY;BYDAY=1MO']],
    ['a zero ordinal', ['RRULE:FREQ=MONTHLY;BYDAY=0MO']],
    ['a BYMONTHDAY that is not a number', ['RRULE:FREQ=MONTHLY;BYMONTHDAY=x']],
    ['BYMONTH=13', ['RRULE:FREQ=YEARLY;BYMONTH=13']],
    ['an unreadable EXDATE', ['RRULE:FREQ=DAILY', 'EXDATE:tomorrow']],
    ['an EXDATE in an unknown zone', ['RRULE:FREQ=DAILY', 'EXDATE;TZID=Not/AZone:20270105T090000']],
    ['a line with no value', ['RRULE:FREQ=DAILY', 'EXDATE']],
    ['an unreadable RDATE', ['RRULE:FREQ=DAILY', 'RDATE:next week']],
    ['an impossible RDATE date', ['RRULE:FREQ=DAILY', 'RDATE:20270231T090000']],
    ['an RDATE in an unknown zone', ['RRULE:FREQ=DAILY', 'RDATE;TZID=Not/AZone:20270105T150000']],
    ['an RDATE line with no value', ['RRULE:FREQ=DAILY', 'RDATE']],
    ['an unknown line', ['RRULE:FREQ=DAILY', 'X-FOO:bar']],
  ])('%s is malformed', (_name, recurrence) => {
    expect(reasonOf(mapGoogleRecurrence(master(recurrence), NY))).toBe('malformed')
  })

  it.each<[string, Partial<GoogleRecurringMaster>]>([
    ['no start', { start: null }],
    ['a start with neither date nor dateTime', { start: {} }],
    ['no end', { end: undefined }],
    ['an end with no dateTime', { end: { date: '2027-01-05' } }],
    ['an unreadable start', { start: at('not a time') }],
    ['an unreadable end', { end: at('not a time') }],
  ])('a master with %s is malformed', (_name, overrides) => {
    expect(reasonOf(mapGoogleRecurrence(master(['RRULE:FREQ=DAILY'], overrides), NY))).toBe(
      'malformed',
    )
  })
})

describe('providerSlotOn', () => {
  const RULE = { timeZone: NY, startsAt: null, startMinutes: 540, importOffsetMin: 0 }
  const on = new Date('2027-03-15T20:00:00Z')

  it.each([
    ['the rule time on the local day', RULE, '2027-03-15T13:00:00Z'],
    [
      'the first start’s own time when a rule edit moved the rule off it',
      { ...RULE, startsAt: new Date('2027-01-04T12:30:00Z') },
      '2027-03-15T11:30:00Z',
    ],
    [
      'the rule time when the first start stands at it',
      { ...RULE, startsAt: new Date('2027-01-04T14:00:00Z') },
      '2027-03-15T13:00:00Z',
    ],
    ['the time before a move of the series', { ...RULE, importOffsetMin: 60 }, '2027-03-15T12:00Z'],
    // The day before, on which clocks change.
    ['the day before a move over midnight', { ...RULE, importOffsetMin: 600 }, '2027-03-15T03:00Z'],
    ['UTC for a series with no zone', { ...RULE, timeZone: null }, '2027-03-15T09:00:00Z'],
  ])('gives %s', (_name, rule, expected) => {
    expect(providerSlotOn(rule, on)).toEqual(new Date(expected))
  })
})
