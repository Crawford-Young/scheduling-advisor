import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { localDayDiff, shiftLocalDays } from '@/lib/calendar-shift'

// A zone with a DST change, so a wall-clock shift differs from +24h steps.
const ZONE = 'America/New_York'
let savedTz: string | undefined

beforeEach(() => {
  savedTz = process.env.TZ
  process.env.TZ = ZONE
})
afterEach(() => {
  if (savedTz === undefined) delete process.env.TZ
  else process.env.TZ = savedTz
})

describe('shiftLocalDays', () => {
  it('keeps the local wall-clock time across a DST change', () => {
    // Sat 7 Mar 2026 09:00 EST → Mon 9 Mar 2026 09:00 EDT (47 hours later).
    const shifted = shiftLocalDays('2026-03-07T14:00:00.000Z', 2)
    expect(shifted).toBe('2026-03-09T13:00:00.000Z')
    expect(new Date(shifted).getHours()).toBe(9)
  })

  it('moves backwards with a negative count and is identity at 0', () => {
    expect(shiftLocalDays('2026-01-07T14:00:00.000Z', -2)).toBe('2026-01-05T14:00:00.000Z')
    expect(shiftLocalDays('2026-01-07T14:00:00.000Z', 0)).toBe('2026-01-07T14:00:00.000Z')
  })
})

describe('localDayDiff', () => {
  it('counts local calendar days, not 24h blocks', () => {
    const late = new Date(2026, 0, 5, 23, 30)
    const early = new Date(2026, 0, 6, 0, 15)
    expect(localDayDiff(late, early)).toBe(1)
    expect(localDayDiff(early, late)).toBe(-1)
    expect(localDayDiff(new Date(2026, 2, 7, 9), new Date(2026, 2, 9, 9))).toBe(2)
    expect(localDayDiff(early, new Date(2026, 0, 6, 22))).toBe(0)
  })
})
