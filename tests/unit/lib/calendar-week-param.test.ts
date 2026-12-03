import { afterEach, describe, expect, it, vi } from 'vitest'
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
  afterEach(() => {
    vi.useRealTimers()
  })

  function atMidweek(): void {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(MIDWEEK)
  }

  it('falls back to the LOCAL Sunday that starts the week, as the calendar displays it', () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    // A Sunday late evening stays in its own week (the old Monday-first
    // fallback showed the previous one).
    vi.setSystemTime(new Date(2026, 4, 31, 23, 30))
    expect(resolveWeekStart(undefined)).toBe(MIDWEEK_SUNDAY)
    // Saturday just before midnight still belongs to the week of 31 May.
    vi.setSystemTime(new Date(2026, 5, 6, 23, 59))
    expect(resolveWeekStart(undefined)).toBe(MIDWEEK_SUNDAY)
  })

  it('passes a valid YYYY-MM-DD value through unchanged', () => {
    expect(resolveWeekStart('2026-06-01')).toBe('2026-06-01')
  })

  it('falls back to the current week start when the param is absent', () => {
    atMidweek()
    expect(resolveWeekStart(undefined)).toBe(MIDWEEK_SUNDAY)
  })

  it('falls back to the current week start for a malformed value', () => {
    atMidweek()
    expect(resolveWeekStart('garbage')).toBe(MIDWEEK_SUNDAY)
  })

  it('falls back to the current week start for a non-existent calendar date', () => {
    atMidweek()
    expect(resolveWeekStart('2026-13-99')).toBe(MIDWEEK_SUNDAY)
  })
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
