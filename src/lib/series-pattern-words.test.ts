import { describe, expect, it } from 'vitest'
import {
  buildSeriesLinks,
  describeSeriesPattern,
  ruleDaysOf,
  seriesHref,
  variantsOnRuleDays,
  weekdayName,
  type SeriesPatternInput,
} from './series-pattern-words'
import type { Sharing } from '@/lib/sharing-strictness'

// cybond-specs#46 PR-A: a series' pattern in words ("Every weekday"), the line
// the calendar popover, the edit dialog and the Events list show. Weekdays are
// stored Sunday-first (0-6) and listed Monday-first.

const SUN = 0
const MON = 1
const TUE = 2
const WED = 3
const THU = 4
const FRI = 5
const SAT = 6

const BASE: SeriesPatternInput = {
  freq: 'weekly',
  weekdays: null,
  dayOfMonth: null,
  nthOrdinal: null,
  nthWeekday: null,
  month: null,
}

function weekly(weekdays: readonly number[] | null): SeriesPatternInput {
  return { ...BASE, weekdays }
}

describe('describeSeriesPattern — daily', () => {
  it('says "Every day"', () => {
    expect(describeSeriesPattern({ ...BASE, freq: 'daily' })).toBe('Every day')
  })
})

describe('describeSeriesPattern — weekly', () => {
  it.each([
    ['every day of the week', [SUN, MON, TUE, WED, THU, FRI, SAT], 'Every day'],
    ['Monday to Friday', [MON, TUE, WED, THU, FRI], 'Every weekday'],
    ['Monday to Friday, stored out of order', [FRI, MON, WED, TUE, THU], 'Every weekday'],
    ['Saturday and Sunday', [SAT, SUN], 'Weekends'],
    ['one day', [TUE], 'Every Tuesday'],
    ['Sunday alone', [SUN], 'Every Sunday'],
    ['Mon, Wed, Fri', [MON, WED, FRI], 'Mon, Wed, Fri'],
    ['Sunday listed last', [SUN, WED], 'Wed, Sun'],
    ['the weekdays plus Saturday', [MON, TUE, WED, THU, FRI, SAT], 'Mon, Tue, Wed, Thu, Fri, Sat'],
    ['four weekdays', [MON, TUE, WED, THU], 'Mon, Tue, Wed, Thu'],
    ['a day stored twice', [MON, MON, THU], 'Mon, Thu'],
  ])('names %s', (_name, days, words) => {
    expect(describeSeriesPattern(weekly(days))).toBe(words)
  })

  it('says "Every week" when no weekday is stored', () => {
    expect(describeSeriesPattern(weekly(null))).toBe('Every week')
    expect(describeSeriesPattern(weekly([]))).toBe('Every week')
  })
})

describe('describeSeriesPattern — monthly', () => {
  it.each([
    [1, 'Monthly on the 1st'],
    [2, 'Monthly on the 2nd'],
    [3, 'Monthly on the 3rd'],
    [4, 'Monthly on the 4th'],
    [11, 'Monthly on the 11th'],
    [12, 'Monthly on the 12th'],
    [13, 'Monthly on the 13th'],
    [21, 'Monthly on the 21st'],
    [22, 'Monthly on the 22nd'],
    [23, 'Monthly on the 23rd'],
    [31, 'Monthly on the 31st'],
  ])('names day %i of the month', (dayOfMonth, words) => {
    expect(describeSeriesPattern({ ...BASE, freq: 'monthly', dayOfMonth })).toBe(words)
  })

  it('reads a missing day of the month as the 1st', () => {
    expect(describeSeriesPattern({ ...BASE, freq: 'monthly' })).toBe('Monthly on the 1st')
  })

  it.each([
    [1, MON, 'Monthly on the 1st Monday'],
    [2, TUE, 'Monthly on the 2nd Tuesday'],
    [3, THU, 'Monthly on the 3rd Thursday'],
    [4, SAT, 'Monthly on the 4th Saturday'],
    [-1, SUN, 'Monthly on the last Sunday'],
  ])('names the nth weekday (%i, day %i)', (nthOrdinal, nthWeekday, words) => {
    expect(describeSeriesPattern({ ...BASE, freq: 'monthly', nthOrdinal, nthWeekday })).toBe(words)
  })

  it('falls back to the day of the month when only half of the nth rule is stored', () => {
    expect(describeSeriesPattern({ ...BASE, freq: 'monthly', nthOrdinal: 2, dayOfMonth: 9 })).toBe(
      'Monthly on the 9th',
    )
  })
})

describe('describeSeriesPattern — yearly', () => {
  it.each([
    [1, 1, 'Yearly on January 1'],
    [3, 5, 'Yearly on March 5'],
    [12, 31, 'Yearly on December 31'],
  ])('names month %i day %i', (month, dayOfMonth, words) => {
    expect(describeSeriesPattern({ ...BASE, freq: 'yearly', month, dayOfMonth })).toBe(words)
  })

  it('reads a missing month and day as January 1', () => {
    expect(describeSeriesPattern({ ...BASE, freq: 'yearly' })).toBe('Yearly on January 1')
  })
})

describe('describeSeriesPattern — per-day variants', () => {
  const variant = { weekday: MON }

  it('adds nothing when the variants are absent or empty', () => {
    expect(describeSeriesPattern({ ...BASE, freq: 'daily', dayVariants: [] })).toBe('Every day')
  })

  it('counts the variants after the words', () => {
    expect(
      describeSeriesPattern({
        ...weekly([MON, TUE, WED, THU, FRI]),
        dayVariants: [variant, variant, variant, variant, variant],
      }),
    ).toBe('Every weekday: 5 variants')
    expect(
      describeSeriesPattern({ ...BASE, freq: 'daily', dayVariants: Array(7).fill(variant) }),
    ).toBe('Every day: 7 variants')
  })

  it('says "1 variant" for one', () => {
    expect(describeSeriesPattern({ ...weekly([MON, WED]), dayVariants: [variant] })).toBe(
      'Mon, Wed: 1 variant',
    )
  })
})

describe('seriesHref', () => {
  it('opens the series on the Events page', () => {
    expect(seriesHref('series-1')).toBe('/events?edit=series-1')
  })

  it('encodes the id', () => {
    expect(seriesHref('a b&c')).toBe('/events?edit=a%20b%26c')
  })
})

describe('buildSeriesLinks', () => {
  const CLOSED = {
    visibility: 'private' as const,
    locationVisible: false,
    descriptionVisible: false,
    details: [],
  }

  it('maps each series id to its words and link', () => {
    expect(
      buildSeriesLinks([
        { ...weekly([MON, WED, FRI]), timeZone: 'Asia/Tokyo', ...CLOSED, id: 's-1' },
        { ...BASE, freq: 'daily', timeZone: 'Europe/Berlin', ...CLOSED, id: 's-2' },
      ]),
    ).toEqual({
      's-1': {
        pattern: 'Mon, Wed, Fri',
        href: '/events?edit=s-1',
        hasVariants: false,
        timeZone: 'Asia/Tokyo',
        ruleDays: [MON, WED, FRI],
        sharing: CLOSED,
      },
      's-2': {
        pattern: 'Every day',
        href: '/events?edit=s-2',
        hasVariants: false,
        timeZone: 'Europe/Berlin',
        ruleDays: [SUN, MON, TUE, WED, THU, FRI, SAT],
        sharing: CLOSED,
      },
    })
  })

  it('carries what the series shares, its own blocks by id with no text of theirs', () => {
    const details: Sharing['details'] = [
      { id: 'n1', kind: 'note', text: 'Bring chalk', shared: true },
      { id: 'n2', kind: 'note', text: 'Water', shared: false },
    ]
    const links = buildSeriesLinks([
      {
        ...weekly([MON, TUE]),
        dayVariants: [
          { weekday: MON, details: [{ id: 'n9', kind: 'note', text: 'Rope', shared: true }] },
        ],
        visibility: 'friends',
        locationVisible: true,
        descriptionVisible: false,
        details,
        id: 's-1',
      },
    ])

    expect(links['s-1']!.sharing).toEqual({
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: false,
      details: [
        { id: 'n1', shared: true },
        { id: 'n2', shared: false },
      ],
    })
  })

  it('says whether a series has per-day variants, read from the list it already has', () => {
    expect(
      buildSeriesLinks([
        { ...weekly([MON, TUE]), dayVariants: [{ weekday: MON }], ...CLOSED, id: 's-1' },
        { ...weekly([MON, TUE]), dayVariants: [], ...CLOSED, id: 's-2' },
      ]),
    ).toEqual({
      's-1': expect.objectContaining({ pattern: 'Mon, Tue: 1 variant', hasVariants: true }),
      's-2': expect.objectContaining({ pattern: 'Mon, Tue', hasVariants: false }),
    })
  })

  // "Every <Weekday>" reads the weekday where core does: the series' zone,
  // UTC when it has none (`DEFAULT_TIME_ZONE`), never the browser's.
  it('carries the series zone, UTC when it has none', () => {
    const links = buildSeriesLinks([
      { ...weekly([MON]), timeZone: null, ...CLOSED, id: 's-1' },
      { ...weekly([MON]), ...CLOSED, id: 's-2' },
    ])
    expect(links['s-1']!.timeZone).toBe('UTC')
    expect(links['s-2']!.timeZone).toBe('UTC')
  })

  // The days a weekday's own edit can stand on (core's NOT_ON_SERIES_DAY,
  // SERIES_DAY_FREQ_ERROR): a weekly series' weekdays, every day of a daily
  // one, and none for a monthly or yearly series or a weekly one with none.
  it('lists the weekdays the rule generates on, none outside weekly and daily', () => {
    const links = buildSeriesLinks([
      { ...weekly([FRI, MON]), ...CLOSED, id: 's-1' },
      { ...weekly(null), ...CLOSED, id: 's-2' },
      { ...BASE, freq: 'monthly', dayOfMonth: 3, ...CLOSED, id: 's-3' },
      { ...BASE, freq: 'yearly', month: 3, dayOfMonth: 5, ...CLOSED, id: 's-4' },
    ])
    expect(links['s-1']!.ruleDays).toEqual([FRI, MON])
    expect(links['s-2']!.ruleDays).toEqual([])
    expect(links['s-3']!.ruleDays).toEqual([])
    expect(links['s-4']!.ruleDays).toEqual([])
  })

  it('is empty for no series', () => {
    expect(buildSeriesLinks([])).toEqual({})
  })
})

describe('ruleDaysOf', () => {
  it.each([
    ['daily', [MON], [SUN, MON, TUE, WED, THU, FRI, SAT]],
    ['weekly', [FRI, MON], [FRI, MON]],
    ['monthly', [MON], []],
    ['none', [MON], []],
  ] as const)('gives a %s rule its days', (freq, weekdays, days) => {
    expect(ruleDaysOf(freq, weekdays)).toEqual(days)
  })
})

describe('variantsOnRuleDays', () => {
  it('keeps the variants on the days the rule runs', () => {
    const variants = [
      { weekday: MON, title: 'Legs' },
      { weekday: WED, title: 'Core' },
    ]

    expect(variantsOnRuleDays(variants, 'weekly', [WED, FRI])).toEqual([variants[1]])
    expect(variantsOnRuleDays(variants, 'daily', [])).toEqual(variants)
    expect(variantsOnRuleDays(variants, 'yearly', [MON])).toEqual([])
  })
})

describe('weekdayName', () => {
  it('names a Sunday-first weekday in full', () => {
    expect([SUN, MON, TUE, WED, THU, FRI, SAT].map(weekdayName)).toEqual([
      'Sunday',
      'Monday',
      'Tuesday',
      'Wednesday',
      'Thursday',
      'Friday',
      'Saturday',
    ])
  })
})
