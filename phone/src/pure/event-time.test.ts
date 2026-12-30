import {
  formatStartAndLength,
  lengthText,
  formatTime,
  formatTimeRange,
  formatUntil,
} from './event-time'

const UTC = 'UTC'
const on = (time: string, day = '05'): string => `2027-01-${day}T${time}:00.000Z`
// Narrow and ordinary no-break spaces, en and em dashes.
const UNWANTED = /[\u00a0\u202f\u2013\u2014]/

describe('formatTime', () => {
  it('writes 12 hour times, with noon and midnight as 12', () => {
    expect(formatTime(on('00:05'), UTC, false)).toBe('12:05 AM')
    expect(formatTime(on('12:00'), UTC, false)).toBe('12:00 PM')
    expect(formatTime(on('17:30'), UTC, false)).toBe('5:30 PM')
  })

  it('writes 24 hour times without padding the hour', () => {
    expect(formatTime(on('00:05'), UTC, true)).toBe('0:05')
    expect(formatTime(on('17:30'), UTC, true)).toBe('17:30')
  })

  it('uses the named zone', () => {
    expect(formatTime(on('22:30'), 'America/New_York', false)).toBe('5:30 PM')
  })
})

describe('formatTimeRange', () => {
  it('says AM or PM once when both ends share it', () => {
    expect(formatTimeRange(on('17:30'), on('18:30'), UTC, false)).toBe('5:30 to 6:30 PM')
    expect(formatTimeRange(on('07:00'), on('07:45'), UTC, false)).toBe('7:00 to 7:45 AM')
  })

  it('says both when they differ', () => {
    expect(formatTimeRange(on('11:30'), on('12:15'), UTC, false)).toBe('11:30 AM to 12:15 PM')
  })

  it('says both when the end is on another day', () => {
    expect(formatTimeRange(on('23:00'), on('23:30', '06'), UTC, false)).toBe('11:00 PM to 11:30 PM')
  })

  it('writes 24 hour ranges', () => {
    expect(formatTimeRange(on('17:30'), on('18:30'), UTC, true)).toBe('17:30 to 18:30')
  })

  it('gives the start alone when there is no end, or it is the start', () => {
    expect(formatTimeRange(on('17:30'), null, UTC, false)).toBe('5:30 PM')
    expect(formatTimeRange(on('17:30'), on('17:30'), UTC, false)).toBe('5:30 PM')
  })

  it('uses plain spaces and no dashes', () => {
    expect(formatTimeRange(on('11:30'), on('12:15'), UTC, false)).not.toMatch(UNWANTED)
  })
})

describe('formatStartAndLength', () => {
  it.each([
    ['19:45', '7:15 PM, 30 min'],
    ['20:15', '7:15 PM, 1 hr'],
    ['20:45', '7:15 PM, 1 hr 30 min'],
    ['21:15', '7:15 PM, 2 hr'],
  ])('writes the length up to %s', (end, text) => {
    expect(formatStartAndLength(on('19:15'), on(end), UTC, false)).toBe(text)
  })

  it('writes 24 hour starts', () => {
    expect(formatStartAndLength(on('19:15'), on('19:45'), UTC, true)).toBe('19:15, 30 min')
  })

  it('gives the start alone with no end or no length', () => {
    expect(formatStartAndLength(on('19:15'), null, UTC, false)).toBe('7:15 PM')
    expect(formatStartAndLength(on('19:15'), on('19:15'), UTC, false)).toBe('7:15 PM')
  })
})

describe('formatUntil', () => {
  it('writes when an event from the day before ends', () => {
    expect(formatUntil(on('01:00'), UTC, false)).toBe('until 1:00 AM')
    expect(formatUntil(on('01:00'), UTC, true)).toBe('until 1:00')
  })
})

describe('lengthText', () => {
  it.each([
    [30, '30 min'],
    [60, '1 hr'],
    [135, '2 hr 15 min'],
  ])('writes %i minutes as %s', (minutes, text) => {
    expect(lengthText(minutes)).toBe(text)
  })
})
