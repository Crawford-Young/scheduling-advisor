import { describe, it, expect } from 'vitest'
import { fixedWarning, fixedWarningOnce, overlapsFixed } from '@/lib/chat/overlaps-fixed'
import { localDayRange } from '@/lib/chat/day-range'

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
  return overlapsFixed({ date: DATE, start, end }, dayEvents as never, localDayRange(DATE)).map(
    (e) => e.id,
  )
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
  it('an overnight fixed event from the previous evening overlaps the early morning', () => {
    const overnight = ev('night', 0, 0, {
      start: new Date(2026, 5, 1, 22, 0).toISOString(),
      end: new Date(2026, 5, 2, 2, 0).toISOString(),
    })
    expect(check('01:00', '01:30', [overnight])).toEqual(['night'])
    expect(check('02:00', '03:00', [overnight])).toEqual([])
  })

  it('an all-day fixed event overlaps the day when it only touches part of the range', () => {
    // Stored by someone in another zone: it still covers part of this local day.
    const partial = ev('trip', 0, 0, {
      allDay: true,
      start: new Date(2026, 5, 1, 19, 0).toISOString(),
      end: new Date(2026, 5, 2, 18, 59).toISOString(),
    })
    expect(check('20:00', '21:00', [partial])).toEqual(['trip'])
  })

  it('an all-day fixed event ending exactly at the start of the day does not overlap', () => {
    const before = ev('prev', 0, 0, {
      allDay: true,
      start: new Date(2026, 5, 1, 0, 0).toISOString(),
      end: new Date(2026, 5, 2, 0, 0).toISOString(),
    })
    expect(check('09:00', '10:00', [before])).toEqual([])
  })
})

describe('the warning', () => {
  const named = (title: string) => ev(title, 9, 10, { title }) as never

  it('names what is overlapped, or is none', () => {
    expect(fixedWarning([])).toBeNull()
    expect(fixedWarning([named('Work')])).toBe('This overlaps a fixed event: Work.')
    expect(fixedWarning([named('Work'), named('Lunch')])).toBe(
      'This overlaps fixed events: Work, Lunch.',
    )
  })

  it('of a week names each title once', () => {
    expect(fixedWarningOnce([named('Work'), named('Work')])).toBe(
      'This overlaps a fixed event: Work.',
    )
  })
})
