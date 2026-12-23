import { afterEach, describe, expect, it } from 'vitest'
import { firstWeekSlots } from './first-week'

// The slots a proposeEvent proposal creates in the seven local days from its
// date on. 2026-01-05 is a Monday.
const MONDAY = '2026-01-05'
const WEDNESDAY = '2026-01-07'
const TIMES = { start: '18:00', end: '18:45' } as const
const HOST_ZONE = process.env['TZ']

afterEach(() => {
  if (HOST_ZONE === undefined) delete process.env['TZ']
  else process.env['TZ'] = HOST_ZONE
})

type Input = Parameters<typeof firstWeekSlots>[0]

function dates(input: Omit<Input, 'start' | 'end'>): readonly string[] {
  return firstWeekSlots({ ...input, ...TIMES }).map((slot) => slot.date)
}

const FULL_WEEK = [
  '2026-01-05',
  '2026-01-06',
  '2026-01-07',
  '2026-01-08',
  '2026-01-09',
  '2026-01-10',
  '2026-01-11',
]

describe('firstWeekSlots: one slot', () => {
  it('gives the anchor slot alone for a one-off', () => {
    expect(firstWeekSlots({ date: MONDAY, ...TIMES })).toEqual([{ date: MONDAY, ...TIMES }])
  })

  it('gives the anchor slot alone for a monthly proposal', () => {
    expect(
      firstWeekSlots({ date: MONDAY, ...TIMES, recurrence: 'monthly', recurrenceCount: 6 }),
    ).toEqual([{ date: MONDAY, ...TIMES }])
  })
})

describe('firstWeekSlots: daily', () => {
  it('gives each of the seven days, in order, with the same times', () => {
    expect(firstWeekSlots({ date: MONDAY, ...TIMES, recurrence: 'daily' })).toEqual(
      FULL_WEEK.map((date) => ({ date, ...TIMES })),
    )
  })

  it('stops at the count when it is under seven', () => {
    expect(dates({ date: MONDAY, recurrence: 'daily', recurrenceCount: 3 })).toEqual(
      FULL_WEEK.slice(0, 3),
    )
  })

  it.each([7, 30])('gives seven days for a count of %i', (recurrenceCount) => {
    expect(dates({ date: MONDAY, recurrence: 'daily', recurrenceCount })).toEqual(FULL_WEEK)
  })
})

describe('firstWeekSlots: weekly', () => {
  it('gives the listed weekdays in date order, however they were listed', () => {
    expect(
      dates({ date: MONDAY, recurrence: 'weekly', recurrenceDays: ['Fri', 'Mon', 'Wed'] }),
    ).toEqual(['2026-01-05', '2026-01-07', '2026-01-09'])
  })

  it('puts a weekday before the anchor in the following week, and keeps the anchor first', () => {
    expect(
      dates({ date: WEDNESDAY, recurrence: 'weekly', recurrenceDays: ['Mon', 'Wed'] }),
    ).toEqual(['2026-01-07', '2026-01-12'])
  })

  it('has no slot on the anchor day when its weekday is not listed', () => {
    expect(dates({ date: MONDAY, recurrence: 'weekly', recurrenceDays: ['Tue', 'Sun'] })).toEqual([
      '2026-01-06',
      '2026-01-11',
    ])
  })

  it.each([
    ['absent', undefined],
    ['empty', []],
  ] as const)('falls back to the anchor weekday when the days are %s', (_, recurrenceDays) => {
    expect(
      dates({
        date: WEDNESDAY,
        recurrence: 'weekly',
        ...(recurrenceDays !== undefined && { recurrenceDays }),
      }),
    ).toEqual([WEDNESDAY])
  })

  // The count of a weekly series is in weeks, so it never trims the first one.
  it('does not read the count as a number of sessions', () => {
    expect(
      dates({
        date: MONDAY,
        recurrence: 'weekly',
        recurrenceDays: ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'],
        recurrenceCount: 2,
      }),
    ).toEqual(FULL_WEEK.slice(0, 5))
  })
})

describe('firstWeekSlots: calendar edges', () => {
  it('crosses a month end', () => {
    expect(dates({ date: '2026-02-26', recurrence: 'daily', recurrenceCount: 5 })).toEqual([
      '2026-02-26',
      '2026-02-27',
      '2026-02-28',
      '2026-03-01',
      '2026-03-02',
    ])
  })

  it('crosses a year end', () => {
    expect(
      dates({ date: '2026-12-30', recurrence: 'weekly', recurrenceDays: ['Wed', 'Fri', 'Mon'] }),
    ).toEqual(['2026-12-30', '2027-01-01', '2027-01-04'])
  })

  it.each([
    [
      'America/New_York',
      '2026-03-06',
      [
        '2026-03-06',
        '2026-03-07',
        '2026-03-08',
        '2026-03-09',
        '2026-03-10',
        '2026-03-11',
        '2026-03-12',
      ],
    ],
    [
      'America/New_York',
      '2026-10-30',
      [
        '2026-10-30',
        '2026-10-31',
        '2026-11-01',
        '2026-11-02',
        '2026-11-03',
        '2026-11-04',
        '2026-11-05',
      ],
    ],
    // East of UTC, a date read out of a UTC string falls on the day before.
    ['Pacific/Auckland', MONDAY, FULL_WEEK],
  ])('keeps seven calendar days in %s from %s', (zone, date, expected) => {
    process.env['TZ'] = zone
    expect(dates({ date, recurrence: 'daily' })).toEqual(expected)
  })
})
