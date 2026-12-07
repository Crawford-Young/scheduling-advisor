import { describe, expect, it } from 'vitest'
import { wallClockShiftSeconds } from './wall-clock-shift'

// cybond-specs#26 part 2: "All in series" moves every upcoming occurrence by
// the edited one's shift ON THE WALL CLOCK of the series' zone, so 9:00 → 10:00
// stays 10:00 on both sides of a DST change.
const HOUR_S = 3600
const DAY_S = 86_400

describe('wallClockShiftSeconds', () => {
  it('is the plain difference in UTC', () => {
    expect(
      wallClockShiftSeconds(
        'UTC',
        new Date('2026-03-02T09:00:00Z'),
        new Date('2026-03-02T10:30:00Z'),
      ),
    ).toBe(HOUR_S + HOUR_S / 2)
  })

  it('is negative for an earlier time', () => {
    expect(
      wallClockShiftSeconds(
        'America/New_York',
        new Date('2026-03-02T14:00:00Z'),
        new Date('2026-03-02T13:00:00Z'),
      ),
    ).toBe(-HOUR_S)
  })

  it('counts a move across a spring-forward night as one wall-clock day', () => {
    // Sat Mar 7 09:00 EST (14:00Z) → Sun Mar 8 09:00 EDT (13:00Z): 23 h apart.
    expect(
      wallClockShiftSeconds(
        'America/New_York',
        new Date('2026-03-07T14:00:00Z'),
        new Date('2026-03-08T13:00:00Z'),
      ),
    ).toBe(DAY_S)
  })

  it('is zero when the wall clock does not move', () => {
    const at = new Date('2026-07-01T08:15:00Z')
    expect(wallClockShiftSeconds('Europe/London', at, at)).toBe(0)
  })
})
