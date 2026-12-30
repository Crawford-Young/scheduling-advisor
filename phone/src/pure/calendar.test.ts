import {
  addMonths,
  datesFor,
  hourLabel,
  monthLabel,
  monthTitle,
  monthWeeks,
  rangeLabel,
  stepDate,
  stepName,
  weekdayShort,
  type CalendarViewName,
} from './calendar'

const TUESDAY = '2027-01-05'

describe('datesFor', () => {
  it('shows one day, and three from the date on', () => {
    expect(datesFor('day', TUESDAY)).toEqual([TUESDAY])
    expect(datesFor('three-days', '2027-01-30')).toEqual(['2027-01-30', '2027-01-31', '2027-02-01'])
  })

  it('shows the whole week of the date, from Sunday', () => {
    const week = datesFor('week', TUESDAY)
    expect(week).toHaveLength(7)
    expect([week[0], week[6]]).toEqual(['2027-01-03', '2027-01-09'])
    expect(datesFor('week', '2027-01-03')).toEqual(week)
    expect(datesFor('week', '2027-01-09')).toEqual(week)
  })

  it('lists seven days from the date on in the agenda', () => {
    const dates = datesFor('agenda', TUESDAY)
    expect(dates).toHaveLength(7)
    expect([dates[0], dates[6]]).toEqual([TUESDAY, '2027-01-11'])
  })
})

it.each<[CalendarViewName, string, string, string]>([
  ['day', '2027-01-04', '2027-01-06', 'day'],
  ['three-days', '2027-01-02', '2027-01-08', '3 days'],
  ['week', '2026-12-29', '2027-01-12', 'week'],
  ['agenda', '2026-12-29', '2027-01-12', '7 days'],
])('steps %s by as many days as it shows', (view, before, after, name) => {
  expect(stepDate(view, TUESDAY, -1)).toBe(before)
  expect(stepDate(view, TUESDAY, 1)).toBe(after)
  expect(stepName(view)).toBe(name)
})

describe('names', () => {
  it('gives the month alone in the current year, and with the year in others', () => {
    expect(monthTitle('2027-09-30', TUESDAY)).toBe('September')
    expect(monthTitle('2028-09-30', TUESDAY)).toBe('Sep 2028')
    expect(monthLabel('2027-09-30')).toBe('September 2027')
  })

  it('says which days are on show', () => {
    expect(rangeLabel([TUESDAY])).toBe('Tuesday, January 5')
    expect(rangeLabel(datesFor('week', TUESDAY))).toBe('Sunday, January 3 to Saturday, January 9')
  })

  it('shortens a weekday', () => {
    expect(weekdayShort(TUESDAY)).toBe('Tue')
  })

  it.each([
    [0, '12 AM', '0:00'],
    [9, '9 AM', '9:00'],
    [12, '12 PM', '12:00'],
    [23, '11 PM', '23:00'],
  ])('labels hour %i', (hour, short, long) => {
    expect(hourLabel(hour, false)).toBe(short)
    expect(hourLabel(hour, true)).toBe(long)
  })
})

describe('the month to pick from', () => {
  it('moves by months and lands on the first', () => {
    expect(addMonths('2027-01-31', 1)).toBe('2027-02-01')
    expect(addMonths('2027-01-31', -1)).toBe('2026-12-01')
    expect(addMonths('2027-12-15', 1)).toBe('2028-01-01')
  })

  it('has rows from Sunday to Saturday, with gaps around the month', () => {
    const weeks = monthWeeks('2027-01-20')
    expect(weeks).toHaveLength(6)
    expect(weeks[0]).toEqual([null, null, null, null, null, '2027-01-01', '2027-01-02'])
    expect(weeks[5]).toEqual(['2027-01-31', null, null, null, null, null, null])
  })

  it('has every day of a leap February once, and no empty row', () => {
    const days = monthWeeks('2028-02-10').flatMap((week) => week.filter((date) => date !== null))
    expect(days).toHaveLength(29)
    expect(new Set(days).size).toBe(29)
    expect(monthWeeks('2026-02-10')).toHaveLength(4)
  })
})
