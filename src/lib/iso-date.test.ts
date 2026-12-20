import { describe, expect, it } from 'vitest'
import { DAYS_PER_WEEK, ISO_DATE_LENGTH, MS_PER_DAY, addDays, daysBetween } from './iso-date'

describe('YYYY-MM-DD day helpers', () => {
  it('names a day, a week and the length of a YYYY-MM-DD date', () => {
    expect(MS_PER_DAY).toBe(24 * 60 * 60 * 1000)
    expect(DAYS_PER_WEEK).toBe(7)
    expect('2027-01-04'.length).toBe(ISO_DATE_LENGTH)
  })

  it('moves a date by whole calendar days, across months, years and leap days', () => {
    expect(addDays('2027-01-31', 1)).toBe('2027-02-01')
    expect(addDays('2027-01-01', -1)).toBe('2026-12-31')
    expect(addDays('2028-02-28', 1)).toBe('2028-02-29')
    expect(addDays('2027-03-01', -DAYS_PER_WEEK)).toBe('2027-02-22')
    expect(addDays('2027-05-05', 0)).toBe('2027-05-05')
  })

  it('counts calendar days across both DST changes (US Mar 14, NZ Apr 4)', () => {
    expect(daysBetween('2027-01-04', '2027-04-04')).toBe(90)
    expect(daysBetween('2027-03-13', '2027-03-15')).toBe(2)
    expect(daysBetween('2027-04-05', '2027-04-03')).toBe(-2)
  })
})
