import { describe, expect, it } from 'vitest'
import {
  buildSeriesLinks,
  describeSeriesPattern,
  formatSeriesDayLine,
  ruleDaysOf,
  seriesHref,
  variantsOnRuleDays,
  weekdayName,
  type SeriesPatternInput,
  seriesRowWords,
} from './series-pattern-words'
import type { SeriesSlot } from '@/lib/schemas/series-variants'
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
const NINE = 540

type RuleFields = Omit<SeriesPatternInput, 'slots' | 'dayVariants'>

const BASE: RuleFields = {
  freq: 'weekly',
  weekdays: null,
  dayOfMonth: null,
  nthOrdinal: null,
  nthWeekday: null,
  month: null,
}

function weekly(weekdays: readonly number[] | null): RuleFields {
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

const CLOSED = {
  visibility: 'private' as const,
  locationVisible: false,
  descriptionVisible: false,
  details: [],
}

describe('buildSeriesLinks', () => {
  it('maps each series id to its words and link', () => {
    expect(
      buildSeriesLinks([
        {
          ...weekly([MON, WED, FRI]),
          timeZone: 'Asia/Tokyo',
          ...CLOSED,
          startMinutes: NINE,
          id: 's-1',
        },
        {
          ...BASE,
          freq: 'daily',
          timeZone: 'Europe/Berlin',
          ...CLOSED,
          startMinutes: NINE,
          id: 's-2',
        },
      ]),
    ).toEqual({
      's-1': {
        pattern: 'Mon, Wed, Fri',
        href: '/events?edit=s-1',
        hasVariants: false,
        timeZone: 'Asia/Tokyo',
        times: [
          { weekday: MON, slot: 0, startMinutes: NINE },
          { weekday: WED, slot: 0, startMinutes: NINE },
          { weekday: FRI, slot: 0, startMinutes: NINE },
        ],
        sharing: CLOSED,
      },
      's-2': {
        pattern: 'Every day',
        href: '/events?edit=s-2',
        hasVariants: false,
        timeZone: 'Europe/Berlin',
        times: [SUN, MON, TUE, WED, THU, FRI, SAT].map((weekday) => ({
          weekday,
          slot: 0,
          startMinutes: NINE,
        })),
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
        startMinutes: NINE,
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
        {
          ...weekly([MON, TUE]),
          dayVariants: [{ weekday: MON }],
          ...CLOSED,
          startMinutes: NINE,
          id: 's-1',
        },
        { ...weekly([MON, TUE]), dayVariants: [], ...CLOSED, startMinutes: NINE, id: 's-2' },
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
      { ...weekly([MON]), timeZone: null, ...CLOSED, startMinutes: NINE, id: 's-1' },
      { ...weekly([MON]), ...CLOSED, startMinutes: NINE, id: 's-2' },
    ])
    expect(links['s-1']!.timeZone).toBe('UTC')
    expect(links['s-2']!.timeZone).toBe('UTC')
  })

  // The days a weekday's own edit can stand on (core's NOT_ON_SERIES_DAY,
  // SERIES_DAY_FREQ_ERROR): a weekly series' weekdays, every day of a daily
  // one, and none for a monthly or yearly series or a weekly one with none.
  it('lists a time for each weekday the rule generates on, none outside weekly and daily', () => {
    const links = buildSeriesLinks([
      { ...weekly([FRI, MON]), ...CLOSED, startMinutes: NINE, id: 's-1' },
      { ...weekly(null), ...CLOSED, startMinutes: NINE, id: 's-2' },
      { ...BASE, freq: 'monthly', dayOfMonth: 3, ...CLOSED, startMinutes: NINE, id: 's-3' },
      {
        ...BASE,
        freq: 'yearly',
        month: 3,
        dayOfMonth: 5,
        ...CLOSED,
        startMinutes: NINE,
        id: 's-4',
      },
    ])
    expect(links['s-1']!.times.map(({ weekday }) => weekday)).toEqual([MON, FRI])
    expect(links['s-2']!.times).toEqual([])
    expect(links['s-3']!.times).toEqual([])
    expect(links['s-4']!.times).toEqual([])
  })

  // cybond-specs#58: "Every Monday, 18:00" names the one time an event stands for.
  it("lists every time of a day, each at its own weekday's start", () => {
    const links = buildSeriesLinks([
      {
        ...weekly([MON, TUE]),
        ...CLOSED,
        startMinutes: NINE,
        slots: [
          { slot: 2, startMinutes: 1080, durationMin: 30 },
          { slot: 3, startMinutes: 1200, durationMin: 30, weekdays: [TUE] },
        ],
        dayVariants: [
          { weekday: MON, title: 'Long' },
          { weekday: MON, slot: 2, startMinutes: 1110 },
        ],
        id: 's-1',
      },
    ])
    expect(links['s-1']!.times).toEqual([
      { weekday: MON, slot: 0, startMinutes: NINE },
      { weekday: MON, slot: 2, startMinutes: 1110 },
      { weekday: TUE, slot: 0, startMinutes: NINE },
      { weekday: TUE, slot: 2, startMinutes: 1080 },
      { weekday: TUE, slot: 3, startMinutes: 1200 },
    ])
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

// cybond-specs#58: the words name every time of the day once a reader gives the
// clock to write them in, and count them when it does not.
describe('describeSeriesPattern: several times a day', () => {
  const slots: readonly SeriesSlot[] = [
    { slot: 1, startMinutes: 1080, durationMin: 30, weekdays: [MON] },
    { slot: 2, startMinutes: 720, durationMin: 30 },
  ]
  const twice = { ...weekly([MON, WED]), startMinutes: 540, slots }

  it('names each time, in time order, with its own weekdays', () => {
    expect(describeSeriesPattern(twice, { use24h: true })).toBe(
      'Mon, Wed at 9:00, 12:00, 18:00 (Mon)',
    )
    expect(describeSeriesPattern(twice, { use24h: false })).toBe(
      'Mon, Wed at 9:00 AM, 12:00 PM, 6:00 PM (Mon)',
    )
  })

  it('counts the times when no clock is given, and puts the variants last', () => {
    const everyDay = { ...twice, slots: [slots[1]!] }
    expect(describeSeriesPattern(everyDay)).toBe('Mon, Wed: 2 times')
    expect(describeSeriesPattern({ ...everyDay, dayVariants: [{}] })).toBe(
      'Mon, Wed: 2 times, 1 variant',
    )
    expect(describeSeriesPattern({ ...twice, dayVariants: [{}, {}] }, { use24h: true })).toBe(
      'Mon, Wed at 9:00, 12:00, 18:00 (Mon): 2 variants',
    )
  })

  it('counts no times when the listed days do not all have the same number', () => {
    expect(describeSeriesPattern(twice)).toBe('Mon, Wed')
    expect(describeSeriesPattern({ ...twice, dayVariants: [{}] })).toBe('Mon, Wed: 1 variant')
  })

  it('counts what each day has, not every time the series lists', () => {
    const alternating: readonly SeriesSlot[] = [
      { slot: 1, startMinutes: 1080, durationMin: 30, weekdays: [MON] },
      { slot: 2, startMinutes: 720, durationMin: 30, weekdays: [WED] },
    ]
    expect(describeSeriesPattern({ ...twice, slots: alternating })).toBe('Mon, Wed: 2 times')
  })

  it('counts a daily series by every day of the week', () => {
    const daily = { ...twice, freq: 'daily' as const, weekdays: null }
    expect(describeSeriesPattern({ ...daily, slots: [slots[1]!] })).toBe('Every day: 2 times')
    expect(describeSeriesPattern(daily)).toBe('Every day')
  })

  it('names no time for a series with one a day', () => {
    const once = { ...weekly([MON]), startMinutes: 540, slots: [] }
    expect(describeSeriesPattern(once, { use24h: true })).toBe('Every Monday')
  })

  it('writes the calendar’s links in the viewer’s clock', () => {
    const links = buildSeriesLinks([{ ...twice, ...CLOSED, id: 's' }], { use24h: false })
    expect(links['s']!.pattern).toBe('Mon, Wed at 9:00 AM, 12:00 PM, 6:00 PM (Mon)')
  })
})

describe('formatSeriesDayLine', () => {
  const day = { weekday: TUE, title: 'Drills', startMinutes: 450, durationMin: 45 }

  it('names the day, its title, its time and its length, on either clock', () => {
    expect(formatSeriesDayLine(day, false)).toBe('Tuesday: Drills, 7:30 AM · 45m')
    expect(formatSeriesDayLine(day, true)).toBe('Tuesday: Drills, 7:30 · 45m')
  })
})

describe('seriesRowWords', () => {
  const base = {
    freq: 'weekly',
    weekdays: [2, 4],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 420,
    durationMin: 30,
    until: null,
  } as const

  it('gives one time a day with no variants and no end as days and one time', () => {
    expect(seriesRowWords({ ...base, slots: [], dayVariants: [] }, false)).toEqual({
      days: 'Tue, Thu',
      times: ['7:00 AM · 30m'],
      notes: [],
    })
  })

  it('keeps the variant count and the end date apart from the times', () => {
    const until = new Date('2026-08-01T12:00:00.000Z')
    const dayVariants = [{ weekday: 2 }]
    expect(seriesRowWords({ ...base, until, slots: [], dayVariants }, false)?.notes).toEqual([
      '1 variant',
      'ends 8/1/2026',
    ])
  })

  it('splits variants from the days and the time', () => {
    const dayVariants = [{ weekday: 2 }, { weekday: 4 }]
    expect(seriesRowWords({ ...base, slots: [], dayVariants }, false)).toEqual({
      days: 'Tue, Thu',
      times: ['7:00 AM · 30m'],
      notes: ['2 variants'],
    })
  })

  it('lists each time in time order, with no count of them', () => {
    const slots = [{ slot: 1, startMinutes: 360, durationMin: 15 }]
    expect(seriesRowWords({ ...base, slots, dayVariants: [] }, false)).toEqual({
      days: 'Tue, Thu',
      times: ['6:00 AM · 15m', '7:00 AM · 30m'],
      notes: [],
    })
  })
})
