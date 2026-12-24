import { afterEach, describe, expect, it } from 'vitest'
import {
  MAX_DAY_RANGE_MS,
  dayRangeSchema,
  localDayRange,
  localWeekRange,
  weekRangeSchema,
} from '@/lib/chat/day-range'

// The browser's local day as two instants (cybond-specs#9). The host zone is
// pinned per test, so the expected instants are literal UTC strings.
const ORIGINAL_TZ = process.env.TZ

afterEach(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ
  else process.env.TZ = ORIGINAL_TZ
})

const HOUR_MS = 60 * 60 * 1000

describe('localDayRange', () => {
  it('spans local midnight to the next local midnight in Chicago', () => {
    process.env.TZ = 'America/Chicago'
    expect(localDayRange('2026-06-02')).toEqual({
      dayStart: '2026-06-02T05:00:00.000Z',
      dayEnd: '2026-06-03T05:00:00.000Z',
    })
  })

  it('is 23 hours on the New York spring-forward day', () => {
    process.env.TZ = 'America/New_York'
    const range = localDayRange('2026-03-08')
    expect(range).toEqual({
      dayStart: '2026-03-08T05:00:00.000Z',
      dayEnd: '2026-03-09T04:00:00.000Z',
    })
  })

  it('is 25 hours on the New York fall-back day', () => {
    process.env.TZ = 'America/New_York'
    const range = localDayRange('2026-11-01')
    expect(Date.parse(range.dayEnd) - Date.parse(range.dayStart)).toBe(25 * HOUR_MS)
    expect(range.dayStart).toBe('2026-11-01T04:00:00.000Z')
  })
})

describe('dayRangeSchema', () => {
  const valid = { dayStart: '2026-06-02T05:00:00.000Z', dayEnd: '2026-06-03T05:00:00.000Z' }

  it('accepts a one-day range', () => {
    expect(dayRangeSchema.safeParse(valid).success).toBe(true)
  })

  it('accepts a range of exactly the maximum length', () => {
    const dayEnd = new Date(Date.parse(valid.dayStart) + MAX_DAY_RANGE_MS).toISOString()
    expect(dayRangeSchema.safeParse({ ...valid, dayEnd }).success).toBe(true)
  })

  it('rejects a range longer than the maximum', () => {
    const dayEnd = new Date(Date.parse(valid.dayStart) + MAX_DAY_RANGE_MS + 1).toISOString()
    expect(dayRangeSchema.safeParse({ ...valid, dayEnd }).success).toBe(false)
  })

  it('rejects an end at or before the start', () => {
    expect(dayRangeSchema.safeParse({ ...valid, dayEnd: valid.dayStart }).success).toBe(false)
    expect(
      dayRangeSchema.safeParse({ dayStart: valid.dayEnd, dayEnd: valid.dayStart }).success,
    ).toBe(false)
  })

  it('rejects values that are not ISO datetimes', () => {
    expect(dayRangeSchema.safeParse({ ...valid, dayStart: '2026-06-02' }).success).toBe(false)
    expect(dayRangeSchema.safeParse({ ...valid, dayEnd: 'tomorrow' }).success).toBe(false)
    expect(dayRangeSchema.safeParse('2026-06-02').success).toBe(false)
  })

  it('rejects unknown keys', () => {
    expect(dayRangeSchema.safeParse({ ...valid, userId: 'u2' }).success).toBe(false)
  })
})

describe('localWeekRange', () => {
  it('spans seven local days from the given one, over a month end', () => {
    process.env.TZ = 'America/Chicago'
    expect(localWeekRange('2026-06-26')).toEqual({
      dayStart: '2026-06-26T05:00:00.000Z',
      dayEnd: '2026-07-03T05:00:00.000Z',
    })
  })

  it('is an hour longer over the New York fall-back day, and the server still takes it', () => {
    process.env.TZ = 'America/New_York'
    const range = localWeekRange('2026-10-29')
    expect(Date.parse(range.dayEnd) - Date.parse(range.dayStart)).toBe((7 * 24 + 1) * HOUR_MS)
    expect(weekRangeSchema.safeParse(range).success).toBe(true)
  })
})
