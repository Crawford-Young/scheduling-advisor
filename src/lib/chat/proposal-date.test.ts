import { describe, expect, it } from 'vitest'
import { isCalendarDate, skippedProposalTime, skippedTimeMessage } from './proposal-date'

// A proposed event names a calendar day and two wall times. A day the calendar
// does not have rolls over in `new Date` (Feb 30 becomes Mar 2), and a wall
// time the spring clock change skips names no instant, so neither can be saved
// as the person read it on the card.

describe('isCalendarDate', () => {
  it.each([
    ['2028-02-29', 'Feb 29 in a leap year'],
    ['2000-02-29', 'Feb 29 in a leap century year'],
    ['2027-04-30', 'the last day of a 30-day month'],
    ['2027-01-31', 'the 31st of a 31-day month'],
    ['2027-12-31', 'the last day of the year'],
  ])('accepts %s (%s)', (date) => {
    expect(isCalendarDate(date)).toBe(true)
  })

  it.each([
    ['2027-02-29', 'Feb 29 outside a leap year'],
    ['1900-02-29', 'Feb 29 in a century year that is not a leap year'],
    ['2027-02-30', 'Feb 30'],
    ['2027-04-31', 'the 31st of a 30-day month'],
    ['2027-09-31', 'the 31st of September'],
    ['2027-13-01', 'month 13'],
    ['2027-00-10', 'month 0'],
    ['2027-01-00', 'day 0'],
    ['2027-1-05', 'a malformed date'],
  ])('rejects %s (%s)', (date) => {
    expect(isCalendarDate(date)).toBe(false)
  })
})

describe('skippedProposalTime (America/New_York, clocks spring forward 2027-03-14 02:00)', () => {
  const ZONE = 'America/New_York'
  const single = { date: '2027-03-14', start: '09:00', end: '10:00' }

  it('names a start inside the skipped hour', () => {
    expect(skippedProposalTime(ZONE, { ...single, start: '02:30', end: '04:00' })).toBe('02:30')
  })

  it('names an end inside the skipped hour', () => {
    expect(skippedProposalTime(ZONE, { ...single, start: '01:30', end: '02:15' })).toBe('02:15')
  })

  it('names the start first when both fall in the gap', () => {
    expect(skippedProposalTime(ZONE, { ...single, start: '02:00', end: '02:45' })).toBe('02:00')
  })

  it('is null for times either side of the gap on the same day', () => {
    expect(skippedProposalTime(ZONE, { ...single, start: '01:59', end: '03:00' })).toBeNull()
  })

  it('is null for the repeated hour of the autumn change, which exists', () => {
    expect(
      skippedProposalTime(ZONE, { date: '2027-11-07', start: '01:30', end: '01:45' }),
    ).toBeNull()
  })

  it('is null for 02:30 on an ordinary day', () => {
    expect(skippedProposalTime(ZONE, { ...single, date: '2027-03-15', start: '02:30' })).toBeNull()
  })

  it('is null in a zone with no clock change on that day', () => {
    expect(skippedProposalTime('UTC', { ...single, start: '02:30', end: '03:00' })).toBeNull()
  })

  it('is null for a recurring proposal: its series slot resolves past the gap (#628)', () => {
    expect(
      skippedProposalTime(ZONE, { ...single, start: '02:30', end: '03:00', recurrence: 'daily' }),
    ).toBeNull()
  })

  it('is null for a malformed date, which the schema refuses first', () => {
    expect(skippedProposalTime(ZONE, { ...single, date: '2027/03/14', start: '02:30' })).toBeNull()
  })

  it('names a skipped time in a gap that ends the day (America/Nuuk, 2026-03-28 23:00)', () => {
    expect(
      skippedProposalTime('America/Nuuk', { date: '2026-03-28', start: '23:15', end: '23:45' }),
    ).toBe('23:15')
  })
})

describe('skippedProposalTime with a time outside the 00:00 to 23:59 clock', () => {
  const proposal = { date: '2027-03-15', start: '23:00', end: '24:00' }

  it.each(['UTC', 'America/New_York'])('reads an end of 24:00 as next midnight (%s)', (zone) => {
    expect(skippedProposalTime(zone, proposal)).toBeNull()
  })

  it.each(['09:60', '25:00'])('never calls %s a clock change', (end) => {
    expect(skippedProposalTime('UTC', { ...proposal, start: '09:00', end })).toBeNull()
  })
})

describe('skippedTimeMessage', () => {
  it('names the time, the day and the zone, and asks for another time', () => {
    expect(skippedTimeMessage('02:30', '2027-03-14', 'America/New_York')).toBe(
      "02:30 doesn't exist on 2027-03-14 in America/New_York because the clocks change that " +
        'night. Pick another time.',
    )
  })
})
