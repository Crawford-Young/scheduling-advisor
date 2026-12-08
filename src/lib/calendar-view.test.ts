import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CALENDAR_VIEW_STORAGE_KEY,
  fromSwitcherValue,
  initialView,
  isTypingTarget,
  parseViewParam,
  pickedCell,
  rangeTitle,
  shortcutFor,
  stepAnchor,
  switchAnchor,
  SWITCHER_LABELS,
  todayAnchor,
  toSwitcherValue,
  viewRange,
} from './calendar-view'

// Local wall-clock dates (the library reads days through local getters).
function day(iso: string, hour = 12): Date {
  const [y, m, d] = iso.split('-').map(Number)
  return new Date(y!, m! - 1, d!, hour)
}

function iso(date: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

describe('parseViewParam', () => {
  it('accepts the four view kinds', () => {
    expect(parseViewParam('day')).toBe('day')
    expect(parseViewParam('3day')).toBe('3day')
    expect(parseViewParam('week')).toBe('week')
    expect(parseViewParam('month')).toBe('month')
  })

  it('reads the retired 4-day view (old links, bookmarks, a stored view) as 3 days', () => {
    expect(parseViewParam('4day')).toBe('3day')
  })

  it('rejects anything else, including a missing value', () => {
    expect(parseViewParam(undefined)).toBeUndefined()
    expect(parseViewParam('')).toBeUndefined()
    expect(parseViewParam('2day')).toBeUndefined()
    expect(parseViewParam('WEEK')).toBeUndefined()
  })
})

describe('todayAnchor', () => {
  it('starts 3 days on yesterday, so today is the middle column', () => {
    const anchor = todayAnchor('3day', day('2026-12-09', 15))
    expect(iso(anchor)).toBe('2026-12-08')
    expect(anchor.getHours()).toBe(0)
    const { start, end } = viewRange('3day', anchor)
    expect([iso(start), iso(end)]).toEqual(['2026-12-08', '2026-12-10'])
  })

  it('reaches back across a month and a year', () => {
    expect(iso(todayAnchor('3day', day('2027-03-01')))).toBe('2027-02-28')
    expect(iso(todayAnchor('3day', day('2027-01-01')))).toBe('2026-12-31')
  })

  it('is today itself in every other view', () => {
    for (const view of ['day', 'week', 'month'] as const) {
      const anchor = todayAnchor(view, day('2026-12-09', 15))
      expect(iso(anchor)).toBe('2026-12-09')
      expect(anchor.getHours()).toBe(0)
    }
  })

  describe('across a DST change (America/New_York)', () => {
    beforeEach(() => {
      vi.stubEnv('TZ', 'America/New_York')
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('reaches back over the 23-hour spring-forward day to its midnight', () => {
      // 8 Mar 2026 is 23h long: 9 Mar midnight − 24h of milliseconds is 7 Mar, 23:00.
      const anchor = todayAnchor('3day', day('2026-03-09', 0))
      expect(iso(anchor)).toBe('2026-03-08')
      expect(anchor.getHours()).toBe(0)
    })
  })
})

describe('switchAnchor', () => {
  it('opens Day, Week and Month on today when leaving the 3 days around today', () => {
    // Wed 9 Dec 2026: the default 3 days are Tue 8 – Thu 10.
    const now = day('2026-12-09', 15)
    const anchor = todayAnchor('3day', now)
    for (const view of ['day', 'week', 'month'] as const) {
      const next = switchAnchor('3day', view, anchor, now)
      expect(iso(next)).toBe('2026-12-09')
      expect(next.getHours()).toBe(0)
    }
  })

  it('opens Week on the week holding today when yesterday was last week (a Sunday)', () => {
    // Sun 13 Dec 2026: the 3 days start on Sat 12, the last day of the week before.
    const now = day('2026-12-13')
    const next = switchAnchor('3day', 'week', todayAnchor('3day', now), now)
    const { start, end } = viewRange('week', next)
    expect([iso(start), iso(end)]).toEqual(['2026-12-13', '2026-12-19'])
  })

  it('opens Month on the month holding today when yesterday was last month (the 1st)', () => {
    // Fri 1 Jan 2027: the 3 days start on Thu 31 Dec 2026.
    const now = day('2027-01-01')
    const next = switchAnchor('3day', 'month', todayAnchor('3day', now), now)
    expect(rangeTitle('month', next)).toBe('January 2027')
  })

  it('opens on today from any 3 days that show it, first or last', () => {
    const now = day('2026-12-09')
    expect(iso(switchAnchor('3day', 'day', day('2026-12-09', 0), now))).toBe('2026-12-09')
    expect(iso(switchAnchor('3day', 'day', day('2026-12-07', 0), now))).toBe('2026-12-09')
  })

  it('opens on the middle day of 3 days that do not show today', () => {
    const now = day('2026-12-09')
    for (const view of ['day', 'week', 'month'] as const) {
      expect(iso(switchAnchor('3day', view, day('2026-12-20', 0), now))).toBe('2026-12-21')
      expect(iso(switchAnchor('3day', view, day('2026-12-10', 0), now))).toBe('2026-12-11')
      expect(iso(switchAnchor('3day', view, day('2026-12-06', 0), now))).toBe('2026-12-07')
    }
  })

  // Owner ruling: 3 days entered by any route centre on the focus day.
  it('enters 3 days on yesterday, today and tomorrow from a view on today', () => {
    const now = day('2026-12-09', 15)
    for (const from of ['day', 'week', 'month'] as const) {
      const next = switchAnchor(from, '3day', todayAnchor(from, now), now)
      expect(next.getHours()).toBe(0)
      const { start, end } = viewRange('3day', next)
      expect([iso(start), iso(end)]).toEqual(['2026-12-08', '2026-12-10'])
    }
  })

  it('enters 3 days centred on the focus day when it is not today, across a month', () => {
    const now = day('2026-12-09')
    for (const from of ['day', 'week', 'month'] as const) {
      const { start, end } = viewRange(
        '3day',
        switchAnchor(from, '3day', day('2027-01-01', 0), now),
      )
      expect([iso(start), iso(end)]).toEqual(['2026-12-31', '2027-01-02'])
    }
  })

  it('round-trips Day → 3 days → Day on the same day, today or not', () => {
    const now = day('2026-12-09')
    for (const focus of ['2026-12-09', '2026-12-20']) {
      const threeDays = switchAnchor('day', '3day', day(focus, 0), now)
      expect(iso(switchAnchor('3day', 'day', threeDays, now))).toBe(focus)
    }
  })

  it('keeps the anchor when staying on a view or switching between Day, Week and Month', () => {
    const now = day('2026-12-09')
    const yesterday = day('2026-12-08', 0)
    for (const view of ['day', '3day', 'week', 'month'] as const) {
      expect(switchAnchor(view, view, yesterday, now)).toBe(yesterday)
    }
    for (const from of ['day', 'week', 'month'] as const) {
      for (const to of ['day', 'week', 'month'] as const) {
        expect(switchAnchor(from, to, yesterday, now)).toBe(yesterday)
      }
    }
  })
})

describe('the view switcher mapping', () => {
  it("shows 3 days in the library's multi-day slot, labelled 3 days", () => {
    expect(toSwitcherValue('3day')).toBe('4day')
    expect(SWITCHER_LABELS).toEqual({ '4day': '3 days' })
  })

  it('passes the other views through both ways', () => {
    for (const view of ['day', 'week', 'month'] as const) {
      expect(toSwitcherValue(view)).toBe(view)
      expect(fromSwitcherValue(view)).toBe(view)
    }
  })

  it('reads a pick of the multi-day slot as 3 days', () => {
    expect(fromSwitcherValue('4day')).toBe('3day')
  })
})

describe('initialView', () => {
  it('prefers a valid URL view over everything else', () => {
    expect(initialView('month', 'day', true)).toBe('month')
  })

  it('falls back to the view this device remembered', () => {
    expect(initialView(undefined, 'day', false)).toBe('day')
  })

  it('ignores a remembered value that is not a view', () => {
    expect(initialView(undefined, 'agenda', false)).toBe('week')
  })

  it('defaults to Week on desktop and 3 days on phones', () => {
    expect(initialView(undefined, null, false)).toBe('week')
    expect(initialView(undefined, null, true)).toBe('3day')
  })

  it('opens a device that remembered the retired 4-day view on 3 days', () => {
    expect(initialView(undefined, '4day', true)).toBe('3day')
    expect(initialView(undefined, '4day', false)).toBe('3day')
  })

  it('names a stable storage key', () => {
    expect(CALENDAR_VIEW_STORAGE_KEY).toBe('cybond:calendar-view')
  })
})

describe('viewRange', () => {
  it('is the anchor day alone in Day view', () => {
    const { start, end } = viewRange('day', day('2026-12-09'))
    expect([iso(start), iso(end)]).toEqual(['2026-12-09', '2026-12-09'])
  })

  it('runs three days from the anchor in 3-day view', () => {
    const { start, end } = viewRange('3day', day('2026-12-30'))
    expect([iso(start), iso(end)]).toEqual(['2026-12-30', '2027-01-01'])
  })

  it("is the anchor's Sunday-first week in Week view", () => {
    const { start, end } = viewRange('week', day('2026-12-09'))
    expect([iso(start), iso(end)]).toEqual(['2026-12-06', '2026-12-12'])
  })

  it("is the anchor's whole month in Month view", () => {
    const { start, end } = viewRange('month', day('2027-02-14'))
    expect([iso(start), iso(end)]).toEqual(['2027-02-01', '2027-02-28'])
  })

  it('returns local midnights', () => {
    const { start, end } = viewRange('day', day('2026-12-09', 18))
    expect(start.getHours()).toBe(0)
    expect(end.getHours()).toBe(0)
  })
})

describe('stepAnchor', () => {
  it('steps one day in Day view', () => {
    expect(iso(stepAnchor('day', day('2026-12-31'), 1))).toBe('2027-01-01')
    expect(iso(stepAnchor('day', day('2026-12-31'), -1))).toBe('2026-12-30')
  })

  it('steps three days in 3-day view, across New Year', () => {
    expect(iso(stepAnchor('3day', day('2026-12-06'), 1))).toBe('2026-12-09')
    expect(iso(stepAnchor('3day', day('2026-12-06'), -1))).toBe('2026-12-03')
    expect(iso(stepAnchor('3day', day('2026-12-30'), 1))).toBe('2027-01-02')
  })

  it("steps from Today's anchor to the next three days and back", () => {
    const today = todayAnchor('3day', day('2026-12-09'))
    expect(iso(stepAnchor('3day', today, 1))).toBe('2026-12-11')
    expect(iso(stepAnchor('3day', today, -1))).toBe('2026-12-05')
  })

  it('steps a week in Week view', () => {
    expect(iso(stepAnchor('week', day('2026-12-09'), 1))).toBe('2026-12-16')
    expect(iso(stepAnchor('week', day('2026-12-09'), -1))).toBe('2026-12-02')
  })

  it('steps a month in Month view, clamping the day to the shorter month', () => {
    expect(iso(stepAnchor('month', day('2026-12-06'), 1))).toBe('2027-01-06')
    expect(iso(stepAnchor('month', day('2027-01-31'), 1))).toBe('2027-02-28')
    expect(iso(stepAnchor('month', day('2027-03-31'), -1))).toBe('2027-02-28')
  })

  describe('across a DST change (America/New_York)', () => {
    beforeEach(() => {
      // Node re-reads the zone when TZ is assigned, so local getters follow it.
      vi.stubEnv('TZ', 'America/New_York')
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('runs in a zone whose offset changes on those days', () => {
      expect(day('2026-03-07').getTimezoneOffset()).not.toBe(day('2026-03-09').getTimezoneOffset())
      expect(day('2026-10-31').getTimezoneOffset()).not.toBe(day('2026-11-02').getTimezoneOffset())
    })

    it('steps over the 25-hour fall-back day to the next midnight', () => {
      // 1 Nov 2026 is 25h long: midnight + 24h of milliseconds is still 1 Nov.
      const next = stepAnchor('day', day('2026-11-01', 0), 1)
      expect(iso(next)).toBe('2026-11-02')
      expect(next.getHours()).toBe(0)
    })

    it('steps back over the 23-hour spring-forward day to the previous midnight', () => {
      // 8 Mar 2026 is 23h long: 9 Mar midnight − 24h of milliseconds is 7 Mar, 23:00.
      const previous = stepAnchor('day', day('2026-03-09', 0), -1)
      expect(iso(previous)).toBe('2026-03-08')
      expect(previous.getHours()).toBe(0)
    })

    it('keeps the week range on local midnights across the change', () => {
      const { start, end } = viewRange('week', day('2026-11-04'))
      expect([iso(start), iso(end)]).toEqual(['2026-11-01', '2026-11-07'])
      expect(end.getHours()).toBe(0)
    })
  })
})

describe('pickedCell', () => {
  it('is the first and only column in Day view', () => {
    expect(pickedCell('day', day('2026-12-09'), day('2026-12-09', 0))).toEqual({
      row: 0,
      column: 0,
    })
  })

  it('counts columns from the anchor in 3-day view, across New Year', () => {
    expect(pickedCell('3day', day('2026-12-30'), day('2027-01-01'))).toEqual({
      row: 0,
      column: 2,
    })
  })

  it('is the weekday column (Sunday first) in Week view', () => {
    // Wed 9 Dec 2026 in the week of Sun 6 Dec.
    expect(pickedCell('week', day('2026-12-07'), day('2026-12-09'))).toEqual({
      row: 0,
      column: 3,
    })
    expect(pickedCell('week', day('2026-12-09'), day('2026-12-12'))).toEqual({
      row: 0,
      column: 6,
    })
  })

  it("is the day's week row and weekday column of the Sunday-first Month grid", () => {
    // 1 Dec 2026 is a Tuesday: the grid's first row starts on Sun 29 Nov.
    expect(pickedCell('month', day('2026-12-20'), day('2026-12-01'))).toEqual({
      row: 0,
      column: 2,
    })
    expect(pickedCell('month', day('2026-12-20'), day('2026-12-09'))).toEqual({
      row: 1,
      column: 3,
    })
    expect(pickedCell('month', day('2026-12-20'), day('2026-12-31'))).toEqual({
      row: 4,
      column: 4,
    })
  })

  it('is null for a day the view does not show', () => {
    expect(pickedCell('day', day('2026-12-09'), day('2026-12-10'))).toBeNull()
    expect(pickedCell('3day', day('2026-12-09'), day('2026-12-08'))).toBeNull()
    expect(pickedCell('3day', day('2026-12-09'), day('2026-12-12'))).toBeNull()
    expect(pickedCell('week', day('2026-12-09'), day('2026-12-13'))).toBeNull()
    expect(pickedCell('week', day('2026-12-09'), day('2026-12-05'))).toBeNull()
    // The Month grid's leading and trailing days belong to other months.
    expect(pickedCell('month', day('2026-12-09'), day('2026-11-30'))).toBeNull()
    expect(pickedCell('month', day('2026-12-09'), day('2027-01-01'))).toBeNull()
    expect(pickedCell('month', day('2026-12-09'), day('2025-12-09'))).toBeNull()
  })

  describe('across a DST change (America/New_York)', () => {
    beforeEach(() => {
      vi.stubEnv('TZ', 'America/New_York')
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('counts local days, not 24-hour spans', () => {
      // 1 Nov 2026 is 25h long; Saturday 7 Nov is still the seventh column.
      expect(pickedCell('week', day('2026-11-04'), day('2026-11-07', 0))).toEqual({
        row: 0,
        column: 6,
      })
    })
  })
})

describe('rangeTitle', () => {
  it('names the day in Day view', () => {
    expect(rangeTitle('day', day('2026-12-09'))).toBe('Wed, Dec 9, 2026')
  })

  it('names one month once for a range inside it', () => {
    expect(rangeTitle('3day', day('2026-12-06'))).toBe('Dec 6 – 8, 2026')
    expect(rangeTitle('week', day('2026-12-09'))).toBe('Dec 6 – 12, 2026')
  })

  it('names both months for a range across them', () => {
    expect(rangeTitle('week', day('2026-12-01'))).toBe('Nov 29 – Dec 5, 2026')
  })

  it('names both years for a range across New Year', () => {
    expect(rangeTitle('3day', day('2026-12-31'))).toBe('Dec 31, 2026 – Jan 2, 2027')
  })

  it('names the month in Month view', () => {
    expect(rangeTitle('month', day('2026-12-09'))).toBe('December 2026')
  })
})

describe('shortcutFor', () => {
  it('maps d, x, w and m to the views', () => {
    expect(shortcutFor('d')).toEqual({ type: 'view', view: 'day' })
    expect(shortcutFor('x')).toEqual({ type: 'view', view: '3day' })
    expect(shortcutFor('w')).toEqual({ type: 'view', view: 'week' })
    expect(shortcutFor('m')).toEqual({ type: 'view', view: 'month' })
  })

  it('maps t to today', () => {
    expect(shortcutFor('t')).toEqual({ type: 'today' })
  })

  it('maps j, n and the right arrow to next; k, p and the left arrow to previous', () => {
    for (const key of ['j', 'n', 'ArrowRight']) {
      expect(shortcutFor(key)).toEqual({ type: 'step', direction: 1 })
    }
    for (const key of ['k', 'p', 'ArrowLeft']) {
      expect(shortcutFor(key)).toEqual({ type: 'step', direction: -1 })
    }
  })

  it('maps c to create, / to search and ? to the shortcut sheet', () => {
    expect(shortcutFor('c')).toEqual({ type: 'create' })
    expect(shortcutFor('/')).toEqual({ type: 'search' })
    expect(shortcutFor('?')).toEqual({ type: 'help' })
  })

  it('leaves every other key alone, capitals included', () => {
    expect(shortcutFor('D')).toBeUndefined()
    expect(shortcutFor('Enter')).toBeUndefined()
    expect(shortcutFor('a')).toBeUndefined()
  })
})

describe('isTypingTarget', () => {
  it('is true for text fields, selects and editable content', () => {
    const input = document.createElement('input')
    const textarea = document.createElement('textarea')
    const select = document.createElement('select')
    const editable = document.createElement('div')
    editable.contentEditable = 'true'
    for (const el of [input, textarea, select, editable]) {
      expect(isTypingTarget(el)).toBe(true)
    }
  })

  it('is false for buttons, the body and a missing target', () => {
    expect(isTypingTarget(document.createElement('button'))).toBe(false)
    expect(isTypingTarget(document.body)).toBe(false)
    expect(isTypingTarget(null)).toBe(false)
  })
})
