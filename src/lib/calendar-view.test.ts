import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  anchorFromGridStart,
  anchorFromUrlDate,
  calendarViewStorageKey,
  fromSwitcherValue,
  gridStart,
  initialView,
  isTypingTarget,
  parseViewParam,
  pickedCell,
  rangeTitle,
  shortcutFor,
  stepAnchor,
  SWITCHER_LABELS,
  todayAnchor,
  toSwitcherValue,
  urlDate,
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
  it("is today's local midnight, whatever the view", () => {
    const anchor = todayAnchor(day('2026-12-09', 15))
    expect(iso(anchor)).toBe('2026-12-09')
    expect(anchor.getHours()).toBe(0)
  })

  // Owner ruling: 3 days on today are yesterday, today and tomorrow.
  it('puts today in the middle of 3 days', () => {
    const { start, end } = viewRange('3day', todayAnchor(day('2026-12-09', 15)))
    expect([iso(start), iso(end)]).toEqual(['2026-12-08', '2026-12-10'])
  })

  it('reaches back across a month and a year for the first of 3 days', () => {
    expect(iso(viewRange('3day', todayAnchor(day('2027-03-01'))).start)).toBe('2027-02-28')
    expect(iso(viewRange('3day', todayAnchor(day('2027-01-01'))).start)).toBe('2026-12-31')
  })

  describe('across a DST change (America/New_York)', () => {
    beforeEach(() => {
      vi.stubEnv('TZ', 'America/New_York')
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    it('starts 3 days over the 23-hour spring-forward day on its midnight', () => {
      // 8 Mar 2026 is 23h long: 9 Mar midnight − 24h of milliseconds is 7 Mar, 23:00.
      const { start } = viewRange('3day', todayAnchor(day('2026-03-09', 0)))
      expect(iso(start)).toBe('2026-03-08')
      expect(start.getHours()).toBe(0)
    })
  })
})

// The library draws `dayCount` days from the `date` it is given and reports a
// swipe as that date moved by `dayCount`.
describe('gridStart', () => {
  it('hands the library the day before the middle day for 3 days', () => {
    const start = gridStart('3day', day('2027-01-01', 15))
    expect(iso(start)).toBe('2026-12-31')
    expect(start.getHours()).toBe(0)
  })

  it('hands the library the anchor itself for Day', () => {
    expect(iso(gridStart('day', day('2026-12-09')))).toBe('2026-12-09')
  })

  // #754: the week anchor is the window's second day, never snapped to a Sunday.
  it('hands the library the day before the anchor for Week, whatever its weekday', () => {
    const start = gridStart('week', day('2026-12-12', 15))
    expect(iso(start)).toBe('2026-12-11')
    expect(start.getHours()).toBe(0)
    expect(iso(gridStart('week', day('2027-01-01')))).toBe('2026-12-31')
  })
})

describe('anchorFromGridStart', () => {
  it('reads a 3-day grid start back as its middle day', () => {
    expect(iso(anchorFromGridStart('3day', day('2026-12-31', 0)))).toBe('2027-01-01')
  })

  it('reads a Day grid date back unchanged', () => {
    expect(iso(anchorFromGridStart('day', day('2026-12-09')))).toBe('2026-12-09')
  })

  it("reads a Week grid start back as the window's second day", () => {
    expect(iso(anchorFromGridStart('week', day('2026-12-11', 0)))).toBe('2026-12-12')
    expect(iso(anchorFromGridStart('week', day('2026-12-31', 0)))).toBe('2027-01-01')
  })

  it('turns a library swipe on 3 days into a 3-day step of the middle day', () => {
    // The library reports a swipe left as its date + dayCount.
    const swiped = stepAnchor('3day', gridStart('3day', day('2026-12-09', 0)), 1)
    expect(iso(anchorFromGridStart('3day', swiped))).toBe('2026-12-12')
  })

  it('round-trips through gridStart in every column view', () => {
    for (const view of ['day', '3day', 'week'] as const) {
      expect(iso(anchorFromGridStart(view, gridStart(view, day('2026-12-20', 0))))).toBe(
        '2026-12-20',
      )
    }
  })
})

// #754 (owner spec): a Week URL stores the window's first day; every other
// view's URL stores its anchor (the shown day, the middle of 3, a day in the month).
describe('urlDate', () => {
  it("is the rolling week's first day, the day before its anchor", () => {
    const date = urlDate('week', day('2026-12-12', 15))
    expect(iso(date)).toBe('2026-12-11')
    expect(date.getHours()).toBe(0)
    expect(iso(urlDate('week', day('2027-01-01')))).toBe('2026-12-31')
  })

  it('is the anchor itself in Day, 3 days and Month', () => {
    for (const view of ['day', '3day', 'month'] as const) {
      const date = urlDate(view, day('2026-12-12', 15))
      expect(iso(date)).toBe('2026-12-12')
      expect(date.getHours()).toBe(0)
    }
  })
})

describe('anchorFromUrlDate', () => {
  it('reads a Week URL date as the first day of the window, whatever its weekday', () => {
    // Fri 11 Dec: the window runs Fri 11 – Thu 17, anchored on Sat 12.
    const anchor = anchorFromUrlDate('week', day('2026-12-11', 0))
    expect(iso(anchor)).toBe('2026-12-12')
    expect(viewRange('week', anchor)).toEqual({
      start: day('2026-12-11', 0),
      end: day('2026-12-17', 0),
    })
  })

  it('reads the date of Day, 3 days and Month URLs as their anchor', () => {
    for (const view of ['day', '3day', 'month'] as const) {
      expect(iso(anchorFromUrlDate(view, day('2026-12-11', 0)))).toBe('2026-12-11')
    }
  })

  // A date-only link (search, a session breadcrumb) names the day to show, so
  // a Week opened from it puts that day second, like a date-picker pick.
  it('reads a date with no view as the anchor', () => {
    expect(iso(anchorFromUrlDate(undefined, day('2026-12-11', 0)))).toBe('2026-12-11')
  })

  it('round-trips through urlDate in every view', () => {
    for (const view of ['day', '3day', 'week', 'month'] as const) {
      expect(iso(anchorFromUrlDate(view, urlDate(view, day('2026-12-20', 0))))).toBe('2026-12-20')
    }
  })

  describe('across a DST change (America/New_York)', () => {
    beforeEach(() => {
      vi.stubEnv('TZ', 'America/New_York')
    })

    afterEach(() => {
      vi.unstubAllEnvs()
    })

    // Windows that start the day before, on, and the day after each change
    // (8 Mar 2026 is 23 hours long, 1 Nov 2026 is 25).
    it.each([
      ['2026-03-07', '2026-03-08', '2026-03-13'],
      ['2026-03-08', '2026-03-09', '2026-03-14'],
      ['2026-03-09', '2026-03-10', '2026-03-15'],
      ['2026-10-31', '2026-11-01', '2026-11-06'],
      ['2026-11-01', '2026-11-02', '2026-11-07'],
      ['2026-11-02', '2026-11-03', '2026-11-08'],
    ])('round-trips a Week window starting %s on local midnights', (start, anchor, last) => {
      const read = anchorFromUrlDate('week', day(start, 0))
      expect(iso(read)).toBe(anchor)
      expect(read.getHours()).toBe(0)
      const range = viewRange('week', read)
      expect([iso(range.start), iso(range.end)]).toEqual([start, last])
      const written = urlDate('week', read)
      expect(iso(written)).toBe(start)
      expect(written.getHours()).toBe(0)
    })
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

  // Owner ruling (cybond-specs#18): a phone-width pick never changes what a
  // desktop-width window opens on, so each width keeps its own remembered view.
  it('keeps one stable storage key per width, neither the retired shared key', () => {
    expect(calendarViewStorageKey(true)).toBe('cybond:calendar-view:phone')
    expect(calendarViewStorageKey(false)).toBe('cybond:calendar-view:desktop')
    expect(calendarViewStorageKey(true)).not.toBe('cybond:calendar-view')
    expect(calendarViewStorageKey(false)).not.toBe('cybond:calendar-view')
  })
})

describe('viewRange', () => {
  it('is the anchor day alone in Day view', () => {
    const { start, end } = viewRange('day', day('2026-12-09'))
    expect([iso(start), iso(end)]).toEqual(['2026-12-09', '2026-12-09'])
  })

  it('is the day before the anchor to the day after in 3-day view, across New Year', () => {
    const { start, end } = viewRange('3day', day('2026-12-31'))
    expect([iso(start), iso(end)]).toEqual(['2026-12-30', '2027-01-01'])
  })

  // #754: a rolling window, yesterday to today + 5 when anchored on today.
  it('is the day before the anchor to five days after it in Week view, on a Saturday', () => {
    const { start, end } = viewRange('week', day('2026-12-12'))
    expect([iso(start), iso(end)]).toEqual(['2026-12-11', '2026-12-17'])
  })

  it('is yesterday to today + 5 for the Week anchor that shows today', () => {
    const { start, end } = viewRange('week', todayAnchor(day('2026-12-12', 9)))
    expect([iso(start), iso(end)]).toEqual(['2026-12-11', '2026-12-17'])
  })

  it('is the same window shape on every weekday, never snapped to a Sunday', () => {
    for (const [anchor, first, last] of [
      ['2026-12-13', '2026-12-12', '2026-12-18'],
      ['2026-12-14', '2026-12-13', '2026-12-19'],
      ['2026-12-09', '2026-12-08', '2026-12-14'],
    ] as const) {
      const { start, end } = viewRange('week', day(anchor))
      expect([iso(start), iso(end)]).toEqual([first, last])
    }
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

  it('steps the 3 days around today to the next three days and back', () => {
    const today = todayAnchor(day('2026-12-09'))
    const next = viewRange('3day', stepAnchor('3day', today, 1))
    expect([iso(next.start), iso(next.end)]).toEqual(['2026-12-11', '2026-12-13'])
    const previous = viewRange('3day', stepAnchor('3day', today, -1))
    expect([iso(previous.start), iso(previous.end)]).toEqual(['2026-12-05', '2026-12-07'])
  })

  it('steps a week in Week view', () => {
    expect(iso(stepAnchor('week', day('2026-12-09'), 1))).toBe('2026-12-16')
    expect(iso(stepAnchor('week', day('2026-12-09'), -1))).toBe('2026-12-02')
  })

  it('shifts the rolling week window by seven days either way', () => {
    const today = todayAnchor(day('2026-12-12'))
    const next = viewRange('week', stepAnchor('week', today, 1))
    expect([iso(next.start), iso(next.end)]).toEqual(['2026-12-18', '2026-12-24'])
    const previous = viewRange('week', stepAnchor('week', today, -1))
    expect([iso(previous.start), iso(previous.end)]).toEqual(['2026-12-04', '2026-12-10'])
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
      expect([iso(start), iso(end)]).toEqual(['2026-11-03', '2026-11-09'])
      expect(end.getHours()).toBe(0)
    })

    // Seven distinct local days, each at local midnight, through the 23-hour
    // spring-forward day (8 Mar) and the 25-hour fall-back day (1 Nov).
    it.each([
      ['2026-03-08', '2026-03-07', '2026-03-13'],
      ['2026-03-09', '2026-03-08', '2026-03-14'],
      ['2026-11-01', '2026-10-31', '2026-11-06'],
      ['2026-11-02', '2026-11-01', '2026-11-07'],
    ])('shows 7 distinct local days in the week anchored on %s', (anchor, first, last) => {
      const { start, end } = viewRange('week', day(anchor))
      expect([iso(start), iso(end)]).toEqual([first, last])
      expect([start.getHours(), end.getHours()]).toEqual([0, 0])
      const columns = Array.from(
        { length: 7 },
        (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i),
      )
      expect(new Set(columns.map(iso)).size).toBe(7)
      expect(iso(columns[6]!)).toBe(last)
      columns.forEach((column, i) => {
        expect(pickedCell('week', day(anchor), column)).toEqual({ row: 0, column: i })
      })
    })

    it('reads a grid start on the spring-forward day back to the next local day', () => {
      const anchor = anchorFromGridStart('week', gridStart('week', day('2026-03-09', 0)))
      expect(iso(anchor)).toBe('2026-03-09')
      expect(anchor.getHours()).toBe(0)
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

  it('counts columns from the day before the anchor in 3-day view, across New Year', () => {
    expect(pickedCell('3day', day('2026-12-31'), day('2027-01-01'))).toEqual({
      row: 0,
      column: 2,
    })
    expect(pickedCell('3day', day('2026-12-31'), day('2026-12-31', 0))).toEqual({
      row: 0,
      column: 1,
    })
  })

  it("counts columns from the window's first day (the day before the anchor) in Week view", () => {
    // The window anchored on Sat 12 Dec 2026 is Fri 11 – Thu 17 Dec.
    expect(pickedCell('week', day('2026-12-12'), day('2026-12-11', 0))).toEqual({
      row: 0,
      column: 0,
    })
    expect(pickedCell('week', day('2026-12-12'), day('2026-12-14'))).toEqual({
      row: 0,
      column: 3,
    })
    expect(pickedCell('week', day('2026-12-12'), day('2026-12-17'))).toEqual({
      row: 0,
      column: 6,
    })
  })

  // A date-picker pick anchors the week on the picked day: it is the second column.
  it('puts a picked day that is the anchor in the second Week column', () => {
    for (const picked of ['2026-12-12', '2026-12-13', '2027-01-01']) {
      expect(pickedCell('week', day(picked), day(picked, 0))).toEqual({ row: 0, column: 1 })
    }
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
    expect(pickedCell('3day', day('2026-12-09'), day('2026-12-07'))).toBeNull()
    expect(pickedCell('3day', day('2026-12-09'), day('2026-12-11'))).toBeNull()
    expect(pickedCell('week', day('2026-12-12'), day('2026-12-18'))).toBeNull()
    expect(pickedCell('week', day('2026-12-12'), day('2026-12-10'))).toBeNull()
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
      // 1 Nov 2026 is 25h long; Saturday 7 Nov is still the seventh column of
      // the window anchored on 2 Nov (1 – 7 Nov).
      expect(pickedCell('week', day('2026-11-02'), day('2026-11-07', 0))).toEqual({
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
    expect(rangeTitle('3day', day('2026-12-07'))).toBe('Dec 6 – 8, 2026')
    expect(rangeTitle('week', day('2026-12-12'))).toBe('Dec 11 – 17, 2026')
  })

  it('names both months for a range across them', () => {
    expect(rangeTitle('week', day('2026-12-01'))).toBe('Nov 30 – Dec 6, 2026')
  })

  it('names both years for a range across New Year', () => {
    expect(rangeTitle('3day', day('2027-01-01'))).toBe('Dec 31, 2026 – Jan 2, 2027')
    expect(rangeTitle('week', day('2026-12-28'))).toBe('Dec 27, 2026 – Jan 2, 2027')
    expect(rangeTitle('week', day('2027-01-01'))).toBe('Dec 31, 2026 – Jan 6, 2027')
  })

  it('shortens both years for a narrow header', () => {
    expect(rangeTitle('week', day('2026-12-28'), true)).toBe('Dec 27, ’26 – Jan 2, ’27')
  })

  it('leaves a range inside one year as it is for a narrow header', () => {
    expect(rangeTitle('week', day('2026-12-12'), true)).toBe('Dec 11 – 17, 2026')
    expect(rangeTitle('day', day('2026-12-09'), true)).toBe('Wed, Dec 9, 2026')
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
