import { describe, expect, it } from 'vitest'
import { parseWeekParam, resolveWeekStart, weekParamFromDate } from '@/lib/calendar-week-param'

// Wednesday 3 June 2026, 14:00 local: the Sunday-first week starts 31 May.
const MIDWEEK = new Date(2026, 5, 3, 14, 0)
const MIDWEEK_SUNDAY = '2026-05-31'

describe('parseWeekParam', () => {
  it('passes a valid YYYY-MM-DD value through unchanged', () => {
    expect(parseWeekParam('2026-06-01')).toBe('2026-06-01')
  })

  it('is undefined when the param is absent, malformed or not a real date', () => {
    expect(parseWeekParam(undefined)).toBeUndefined()
    expect(parseWeekParam('garbage')).toBeUndefined()
    expect(parseWeekParam('2026-13-99')).toBeUndefined()
    // A day the month does not have rolls over to a later date instead of failing.
    expect(parseWeekParam('2026-02-30')).toBeUndefined()
    expect(parseWeekParam('2026-02-28')).toBe('2026-02-28')
  })
})

describe('resolveWeekStart', () => {
  // Sat 6 Jun 2026 20:00 in Los Angeles (UTC-7) is already Sun 7 Jun 03:00 UTC.
  const SATURDAY_EVENING_LA = new Date('2026-06-07T03:00:00Z')

  it('falls back to the viewer-zone Sunday, not the UTC one, when the zones disagree', () => {
    expect(resolveWeekStart(undefined, 'UTC', SATURDAY_EVENING_LA)).toBe('2026-06-07')
    expect(resolveWeekStart(undefined, 'America/Los_Angeles', SATURDAY_EVENING_LA)).toBe(
      '2026-05-31',
    )
  })

  it('a Sunday late evening stays in its own week', () => {
    expect(resolveWeekStart(undefined, 'UTC', new Date('2026-05-31T23:30:00Z'))).toBe('2026-05-31')
  })

  it('normalises a valid non-Sunday date to its week Sunday', () => {
    expect(resolveWeekStart('2026-06-03', 'UTC')).toBe(MIDWEEK_SUNDAY)
    expect(resolveWeekStart('2026-06-06', 'UTC')).toBe(MIDWEEK_SUNDAY)
    expect(resolveWeekStart('2026-05-31', 'UTC')).toBe(MIDWEEK_SUNDAY)
  })

  it.each(['garbage', '2026-13-99', '2026-02-30'])(
    'falls back to the current week for %s',
    (bad) => {
      expect(resolveWeekStart(bad, 'UTC', MIDWEEK)).toBe(MIDWEEK_SUNDAY)
    },
  )
})

describe('weekParamFromDate', () => {
  it('formats a date as local YYYY-MM-DD with zero padding', () => {
    expect(weekParamFromDate(new Date(2026, 0, 5, 23, 30))).toBe('2026-01-05')
  })

  it('uses local getters, not UTC substrings', () => {
    const lateEvening = new Date(2026, 6, 22, 23, 45)
    expect(weekParamFromDate(lateEvening)).toBe('2026-07-22')
  })
})
