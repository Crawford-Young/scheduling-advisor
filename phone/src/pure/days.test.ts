import {
  addDays,
  formatDayLabel,
  formatDayTitle,
  hourOfDay,
  localDateOf,
  todayIn,
  weekDates,
  weekStartOf,
  weekdayLetter,
  zonedTime,
} from './days'

const NEW_YORK = 'America/New_York'
const ms = (instant: string): number => Date.parse(instant)

describe('zonedTime', () => {
  it('reads the wall clock of the named zone', () => {
    expect(zonedTime('2027-01-05T22:30:00.000Z', NEW_YORK)).toEqual({
      date: '2027-01-05',
      hour: 17,
      minute: 30,
    })
  })

  it('takes epoch milliseconds too', () => {
    expect(zonedTime(ms('2027-01-05T00:05:00.000Z'), 'UTC')).toEqual({
      date: '2027-01-05',
      hour: 0,
      minute: 5,
    })
  })

  it('handles a quarter-hour offset', () => {
    expect(zonedTime('2027-01-05T00:00:00.000Z', 'Asia/Kathmandu')).toMatchObject({
      hour: 5,
      minute: 45,
    })
  })
})

describe('localDateOf', () => {
  it('gives one instant different dates far either side of UTC', () => {
    const instant = '2027-01-05T10:30:00.000Z'
    expect(localDateOf(instant, 'Pacific/Kiritimati')).toBe('2027-01-06')
    expect(localDateOf(instant, 'Pacific/Pago_Pago')).toBe('2027-01-04')
  })

  it('crosses a year end at local midnight', () => {
    expect(localDateOf('2027-01-01T04:59:59.999Z', NEW_YORK)).toBe('2026-12-31')
    expect(localDateOf('2027-01-01T05:00:00.000Z', NEW_YORK)).toBe('2027-01-01')
  })

  it('moves midnight with daylight saving time', () => {
    expect(localDateOf('2027-03-14T04:30:00.000Z', NEW_YORK)).toBe('2027-03-13')
    expect(localDateOf('2027-03-15T04:30:00.000Z', NEW_YORK)).toBe('2027-03-15')
    expect(localDateOf('2027-11-07T04:30:00.000Z', NEW_YORK)).toBe('2027-11-07')
    expect(localDateOf('2027-11-08T04:30:00.000Z', NEW_YORK)).toBe('2027-11-07')
  })
})

describe('todayIn', () => {
  it('is the local date of now', () => {
    expect(todayIn(ms('2027-01-05T23:00:00.000Z'), 'Europe/Paris')).toBe('2027-01-06')
  })
})

describe('addDays', () => {
  it('steps over month ends, year ends, leap days and DST changes', () => {
    expect(addDays('2026-12-31', 1)).toBe('2027-01-01')
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(addDays('2027-03-13', 2)).toBe('2027-03-15')
    expect(addDays('2027-11-06', 2)).toBe('2027-11-08')
  })
})

describe('weekStartOf and weekDates', () => {
  it('runs Sunday to Saturday', () => {
    expect(weekStartOf('2027-01-03')).toBe('2027-01-03')
    expect(weekStartOf('2027-01-09')).toBe('2027-01-03')
    expect(weekStartOf('2027-01-10')).toBe('2027-01-10')
  })

  it('gives the seven dates of the week, across a year end', () => {
    expect(weekDates('2027-01-01')).toEqual([
      '2026-12-27',
      '2026-12-28',
      '2026-12-29',
      '2026-12-30',
      '2026-12-31',
      '2027-01-01',
      '2027-01-02',
    ])
  })
})

describe('day names', () => {
  it('writes the header title and the full label', () => {
    expect(formatDayTitle('2027-01-05')).toBe('Tuesday, Jan 5')
    expect(formatDayLabel('2027-01-05')).toBe('Tuesday, January 5')
    expect(formatDayTitle('2027-05-09')).toBe('Sunday, May 9')
  })

  it('gives one letter for each day of the week', () => {
    expect(weekDates('2027-01-05').map(weekdayLetter).join('')).toBe('SMTWTFS')
  })
})

describe('hourOfDay', () => {
  it.each([
    [0, undefined, 0],
    [24, undefined, 0],
    [17, undefined, 17],
    [12, 'AM', 0],
    [7, 'am', 7],
    [12, 'PM', 12],
    [5, 'PM', 17],
  ])('reads %s %s as %s', (hour, dayPeriod, expected) => {
    expect(hourOfDay(hour, dayPeriod)).toBe(expected)
  })
})
