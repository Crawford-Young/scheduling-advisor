import { describe, expect, it } from 'vitest'
import { movedSeriesSlot, shiftOnWallClock, wallClockShiftSeconds } from './wall-clock-shift'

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

describe('shiftOnWallClock', () => {
  const HOUR_MIN = 60
  const DAY_MIN = 24 * HOUR_MIN

  it('is the instant itself for no shift', () => {
    const at = new Date('2027-03-13T11:00:00.250Z')
    expect(shiftOnWallClock('America/New_York', at, 0)).toEqual(at)
  })

  it('moves a UTC instant by the plain minutes, keeping its seconds', () => {
    expect(shiftOnWallClock('UTC', new Date('2027-01-05T06:00:30.500Z'), HOUR_MIN)).toEqual(
      new Date('2027-01-05T07:00:30.500Z'),
    )
  })

  it('keeps the wall-clock time across a spring-forward night (23 real hours)', () => {
    // Sat Mar 13 06:00 EST (11:00Z) → Sun Mar 14 06:00 EDT (10:00Z).
    expect(shiftOnWallClock('America/New_York', new Date('2027-03-13T11:00:00Z'), DAY_MIN)).toEqual(
      new Date('2027-03-14T10:00:00Z'),
    )
  })

  it('keeps the wall-clock time back across a fall-back night (25 real hours)', () => {
    // Sun Nov 7 06:00 EST (11:00Z) → Sat Nov 6 06:00 EDT (10:00Z).
    expect(
      shiftOnWallClock('America/New_York', new Date('2027-11-07T11:00:00Z'), -DAY_MIN),
    ).toEqual(new Date('2027-11-06T10:00:00Z'))
  })

  it('is the inverse of wallClockShiftSeconds on the same zone', () => {
    const from = new Date('2027-03-13T11:00:00Z')
    const to = shiftOnWallClock('America/New_York', from, DAY_MIN + HOUR_MIN)
    expect(wallClockShiftSeconds('America/New_York', from, to)).toBe(DAY_S + HOUR_S)
  })
})

describe('movedSeriesSlot', () => {
  const HOUR_MIN = 60
  const DAY_MIN = 24 * HOUR_MIN

  it('is the slot itself for a series never moved', () => {
    const at = new Date('2027-01-11T12:00:00Z')
    expect(movedSeriesSlot({ timeZone: 'UTC', importOffsetMin: 0 }, at)).toEqual(at)
  })

  it("moves the slot by the series' offset on its own wall clock (#474, #496)", () => {
    // Sat Mar 13 06:00 EST moved a day: Sun Mar 14 06:00 EDT.
    const series = { timeZone: 'America/New_York', importOffsetMin: DAY_MIN }
    expect(movedSeriesSlot(series, new Date('2027-03-13T11:00:00Z'))).toEqual(
      new Date('2027-03-14T10:00:00Z'),
    )
  })

  it('reads a series with no zone as UTC, as the move does', () => {
    const series = { timeZone: null, importOffsetMin: -HOUR_MIN }
    expect(movedSeriesSlot(series, new Date('2027-01-11T12:00:00Z'))).toEqual(
      new Date('2027-01-11T11:00:00Z'),
    )
  })
})
