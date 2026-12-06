import { describe, expect, it } from 'vitest'
import {
  initialWindowStart,
  shownWeekSunday,
  stepWindow,
  windowFirstDay,
  windowForDate,
  windowLabel,
} from './three-day-window'

// Local wall-clock dates (the library reads days through local getters).
function day(iso: string, hour = 12): Date {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y!, m! - 1, d!, hour)
}

describe('initialWindowStart', () => {
  // Week of Sun 2026-12-06 .. Sat 2026-12-12.
  it('starts on the ?week= day when it is not a Sunday', () => {
    expect(initialWindowStart('2026-12-08', day('2026-01-01'))).toBe(2)
  })

  it('clamps a late ?week= day so the window stays inside the week', () => {
    expect(initialWindowStart('2026-12-11', day('2026-01-01'))).toBe(4)
    expect(initialWindowStart('2026-12-12', day('2026-01-01'))).toBe(4)
  })

  it("starts on today when a Sunday ?week= names today's week", () => {
    expect(initialWindowStart('2026-12-06', day('2026-12-09'))).toBe(3)
  })

  it("clamps today's weekday too", () => {
    expect(initialWindowStart('2026-12-06', day('2026-12-12', 23))).toBe(4)
  })

  it('starts on Sunday when a Sunday ?week= names another week', () => {
    expect(initialWindowStart('2026-12-13', day('2026-12-09'))).toBe(0)
    expect(initialWindowStart('2026-11-29', day('2026-12-09'))).toBe(0)
  })

  it("starts on today when there is no ?week= (the library shows today's week)", () => {
    expect(initialWindowStart(undefined, day('2026-12-08'))).toBe(2)
    expect(initialWindowStart(undefined, day('2026-12-06', 0))).toBe(0)
  })
})

describe('shownWeekSunday', () => {
  it('snaps a ?week= day to its Sunday, as the library does', () => {
    expect(shownWeekSunday('2026-12-10', day('2026-01-01'))).toBe('2026-12-06')
    expect(shownWeekSunday('2026-12-06', day('2026-01-01'))).toBe('2026-12-06')
    expect(shownWeekSunday('2027-01-01', day('2026-01-01'))).toBe('2026-12-27')
  })

  it("falls back to today's week", () => {
    expect(shownWeekSunday(undefined, day('2026-12-12', 23))).toBe('2026-12-06')
  })
})

describe('stepWindow', () => {
  it('moves forward three days inside the week, stopping at the last full window', () => {
    expect(stepWindow(0, 1)).toEqual({ start: 3, weekDelta: 0 })
    expect(stepWindow(2, 1)).toEqual({ start: 4, weekDelta: 0 })
    expect(stepWindow(3, 1)).toEqual({ start: 4, weekDelta: 0 })
  })

  it('crosses into the next week from the last window', () => {
    expect(stepWindow(4, 1)).toEqual({ start: 0, weekDelta: 1 })
  })

  it('moves back three days inside the week, stopping at Sunday', () => {
    expect(stepWindow(4, -1)).toEqual({ start: 1, weekDelta: 0 })
    expect(stepWindow(2, -1)).toEqual({ start: 0, weekDelta: 0 })
  })

  it('crosses into the previous week from Sunday', () => {
    expect(stepWindow(0, -1)).toEqual({ start: 4, weekDelta: -1 })
  })
})

describe('windowLabel', () => {
  it('names the three days inside one month', () => {
    expect(windowLabel('2026-12-06', 0)).toBe('Dec 6 – 8')
    expect(windowLabel('2026-12-06', 4)).toBe('Dec 10 – 12')
  })

  it('names both months when the window crosses one', () => {
    expect(windowLabel('2026-12-27', 3)).toBe('Dec 30 – Jan 1')
    expect(windowLabel('2026-11-29', 0)).toBe('Nov 29 – Dec 1')
  })
})

describe('windowForDate', () => {
  it("starts the window on the date, in the date's own week", () => {
    expect(windowForDate(day('2026-12-15'))).toEqual({ sunday: '2026-12-13', start: 2 })
    expect(windowForDate(day('2026-12-13', 0))).toEqual({ sunday: '2026-12-13', start: 0 })
  })

  it('clamps a late weekday so the window stays inside the week', () => {
    expect(windowForDate(day('2026-12-18'))).toEqual({ sunday: '2026-12-13', start: 4 })
    expect(windowForDate(day('2027-01-02', 23))).toEqual({ sunday: '2026-12-27', start: 4 })
  })
})

describe('windowFirstDay', () => {
  it("is the local midnight of the window's first day", () => {
    expect(windowFirstDay('2026-12-27', 3)).toEqual(day('2026-12-30', 0))
    expect(windowFirstDay('2026-12-06', 0)).toEqual(day('2026-12-06', 0))
  })
})
