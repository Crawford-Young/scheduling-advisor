import { describe, it, expect } from 'vitest'
import { overlapsFixed } from '@/lib/chat/overlaps-fixed'

// cybond-specs#9: a pure check of a proposal against that day's events.
// Instants are built from LOCAL getters so the test holds in any host zone.

const DATE = '2026-06-02'

function at(h: number, m = 0): string {
  return new Date(2026, 5, 2, h, m).toISOString()
}

function ev(
  id: string,
  startH: number,
  endH: number,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title: `Event ${id}`,
    start: at(startH),
    end: at(endH),
    fixed: true,
    allDay: false,
    ...overrides,
  }
}

function check(
  start: string,
  end: string,
  dayEvents: Array<Record<string, unknown>>,
): readonly string[] {
  return overlapsFixed({ date: DATE, start, end }, dayEvents as never).map((e) => e.id)
}

describe('overlapsFixed', () => {
  it('returns the fixed event a proposal overlaps', () => {
    expect(check('09:30', '10:30', [ev('a', 9, 10)])).toEqual(['a'])
  })

  it('detects a proposal that contains, or sits inside, a fixed event', () => {
    expect(check('08:00', '12:00', [ev('a', 9, 10)])).toEqual(['a'])
    expect(check('09:15', '09:45', [ev('a', 9, 10)])).toEqual(['a'])
  })

  it('treats intervals as half-open: touching ends do not overlap', () => {
    expect(check('10:00', '11:00', [ev('a', 9, 10)])).toEqual([])
    expect(check('08:00', '09:00', [ev('a', 9, 10)])).toEqual([])
  })

  it('ignores events that are not fixed', () => {
    expect(check('09:00', '10:00', [ev('a', 9, 10, { fixed: false })])).toEqual([])
  })

  it('returns every overlapping fixed event, and only those', () => {
    const events = [
      ev('a', 9, 10),
      ev('b', 10, 11),
      ev('c', 13, 14),
      ev('d', 10, 11, { fixed: false }),
    ]
    expect(check('09:30', '10:30', events)).toEqual(['a', 'b'])
  })

  it('returns an empty list when there are no events', () => {
    expect(check('09:00', '10:00', [])).toEqual([])
  })

  it('an all-day fixed event overlaps everything that local day', () => {
    const allDay = ev('wk', 0, 0, {
      allDay: true,
      start: new Date(2026, 5, 2, 0, 0).toISOString(),
      end: new Date(2026, 5, 2, 23, 59).toISOString(),
    })
    expect(check('06:00', '07:00', [allDay])).toEqual(['wk'])
    expect(check('22:00', '23:00', [allDay])).toEqual(['wk'])
  })

  it('an all-day fixed event on another local day does not overlap', () => {
    const otherDay = ev('wk', 0, 0, {
      allDay: true,
      start: new Date(2026, 5, 3, 0, 0).toISOString(),
      end: new Date(2026, 5, 3, 23, 59).toISOString(),
    })
    expect(check('09:00', '10:00', [otherDay])).toEqual([])
  })

  it('a fixed timed event on another local day does not overlap (local-day logic)', () => {
    const nextDay = ev('n', 9, 10, {
      start: new Date(2026, 5, 3, 9, 0).toISOString(),
      end: new Date(2026, 5, 3, 10, 0).toISOString(),
    })
    expect(check('09:00', '10:00', [nextDay])).toEqual([])
  })
})
