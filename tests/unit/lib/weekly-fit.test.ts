import { describe, expect, it } from 'vitest'
import {
  computeWeeklyFit,
  weeklyStreakFromCounts,
  zonedWeekBounds,
  zonedWeekBoundsForDay,
  zonedWeekKey,
} from '@/lib/weekly-fit'

// Every instant here is a literal UTC ISO string and every zone is named, so
// the week maths is independent of the host's own zone (#85: the server runs
// in UTC, the viewer does not).
const NY = 'America/New_York'
const LA = 'America/Los_Angeles'
const TOKYO = 'Asia/Tokyo'
const SANTIAGO = 'America/Santiago'
const HOUR_MS = 60 * 60 * 1000
const WEEK_MS = 7 * 24 * HOUR_MS

function at(iso: string): Date {
  return new Date(iso)
}

describe('zonedWeekBounds', () => {
  it("returns the zone's Sunday 00:00 through the next Sunday 00:00 for a mid-week instant", () => {
    // Wednesday 2026-01-07 15:30 in New York (EST, UTC-5); Jan 4 is a Sunday.
    const { start, end } = zonedWeekBounds(at('2026-01-07T20:30:00.000Z'), NY)

    expect(start).toEqual(at('2026-01-04T05:00:00.000Z'))
    expect(end).toEqual(at('2026-01-11T05:00:00.000Z'))
  })

  it('reads the week off the zone, not UTC: Saturday night in New York is already Sunday in UTC', () => {
    // 2026-01-04T03:00Z is Sunday in UTC but Saturday 22:00 in New York.
    const { start, end } = zonedWeekBounds(at('2026-01-04T03:00:00.000Z'), NY)

    expect(start).toEqual(at('2025-12-28T05:00:00.000Z'))
    expect(end).toEqual(at('2026-01-04T05:00:00.000Z'))
  })

  it('an instant exactly at the zone week start returns that same start', () => {
    const { start, end } = zonedWeekBounds(at('2026-01-04T05:00:00.000Z'), NY)

    expect(start).toEqual(at('2026-01-04T05:00:00.000Z'))
    expect(end).toEqual(at('2026-01-11T05:00:00.000Z'))
  })

  it('UTC is plain UTC midnight', () => {
    const { start, end } = zonedWeekBounds(at('2026-01-07T12:00:00.000Z'), 'UTC')

    expect(start).toEqual(at('2026-01-04T00:00:00.000Z'))
    expect(end).toEqual(at('2026-01-11T00:00:00.000Z'))
  })

  it('a spring-forward week (one 23 h day) is an hour short of seven days', () => {
    // New York springs forward on Sunday 2026-03-08 at 02:00: the week opens
    // at midnight EST (UTC-5) and closes at midnight EDT (UTC-4).
    const { start, end } = zonedWeekBounds(at('2026-03-11T16:00:00.000Z'), NY)

    expect(start).toEqual(at('2026-03-08T05:00:00.000Z'))
    expect(end).toEqual(at('2026-03-15T04:00:00.000Z'))
    expect(end.getTime() - start.getTime()).toBe(WEEK_MS - HOUR_MS)
  })

  it('a fall-back week (one 25 h day) is an hour over seven days', () => {
    // New York falls back on Sunday 2026-11-01 at 02:00: midnight that day is
    // still EDT (UTC-4); the next Sunday's midnight is EST (UTC-5).
    const { start, end } = zonedWeekBounds(at('2026-11-04T16:00:00.000Z'), NY)

    expect(start).toEqual(at('2026-11-01T04:00:00.000Z'))
    expect(end).toEqual(at('2026-11-08T05:00:00.000Z'))
    expect(end.getTime() - start.getTime()).toBe(WEEK_MS + HOUR_MS)
  })

  it('the repeated fall-back hour still lands in the week it belongs to', () => {
    // 01:30 on 2026-11-01 happens twice in New York; the second one (EST) is 06:30Z.
    const { start } = zonedWeekBounds(at('2026-11-01T06:30:00.000Z'), NY)

    expect(start).toEqual(at('2026-11-01T04:00:00.000Z'))
  })
})

describe('zonedWeekBoundsForDay', () => {
  it('returns the week holding a calendar day in the zone, Sunday included', () => {
    // 2026-06-07 is a Sunday; LA is on PDT (UTC-7).
    const { start, end } = zonedWeekBoundsForDay(LA, { year: 2026, month: 5, day: 7 })

    expect(start).toEqual(at('2026-06-07T07:00:00.000Z'))
    expect(end).toEqual(at('2026-06-14T07:00:00.000Z'))
  })

  it('rolls back across a month boundary', () => {
    // Thursday 2026-01-01 → the week opened on Sunday 2025-12-28.
    const { start } = zonedWeekBoundsForDay('UTC', { year: 2026, month: 0, day: 1 })

    expect(start).toEqual(at('2025-12-28T00:00:00.000Z'))
  })

  // #150: Santiago springs forward at Sunday 2026-09-06 00:00 (UTC-4) straight
  // to 01:00 (UTC-3), so that Sunday has no midnight. Its week opens at the
  // first instant of the day, 04:00Z, never at 03:00Z (Saturday 23:00 local).
  describe('a week whose Sunday midnight is skipped by DST (#150)', () => {
    const FIRST_INSTANT_OF_SUNDAY = at('2026-09-06T04:00:00.000Z')

    it("opens at the skipped Sunday's first instant and is an hour short", () => {
      const { start, end } = zonedWeekBoundsForDay(SANTIAGO, { year: 2026, month: 8, day: 9 })

      expect(start).toEqual(FIRST_INSTANT_OF_SUNDAY)
      expect(end).toEqual(at('2026-09-13T03:00:00.000Z'))
      expect(end.getTime() - start.getTime()).toBe(WEEK_MS - HOUR_MS)
    })

    it('closes the week before at that same instant, a full seven days long', () => {
      const { start, end } = zonedWeekBoundsForDay(SANTIAGO, { year: 2026, month: 8, day: 2 })

      expect(start).toEqual(at('2026-08-30T04:00:00.000Z'))
      expect(end).toEqual(FIRST_INSTANT_OF_SUNDAY)
      expect(end.getTime() - start.getTime()).toBe(WEEK_MS)
    })

    it('puts the last Saturday millisecond and the first Sunday instant in adjoining weeks', () => {
      const lastOfSaturday = new Date(FIRST_INSTANT_OF_SUNDAY.getTime() - 1)

      expect(zonedWeekBounds(lastOfSaturday, SANTIAGO).end).toEqual(FIRST_INSTANT_OF_SUNDAY)
      expect(zonedWeekBounds(FIRST_INSTANT_OF_SUNDAY, SANTIAGO).start).toEqual(
        FIRST_INSTANT_OF_SUNDAY,
      )
    })
  })
})

describe('computeWeeklyFit', () => {
  // Wednesday 2026-01-07 12:00 in New York; that week is Jan 4 05:00Z .. Jan 11 05:00Z.
  const now = at('2026-01-07T17:00:00.000Z')

  describe('a tracked series habit', () => {
    const habit = { id: 'ser-1', weeklyTarget: 3 }

    it("counts this series' completed occurrences inside the zone's week", () => {
      const events = [
        { id: 'e1', seriesId: 'ser-1', status: 'completed', startAt: at('2026-01-05T14:00:00Z') },
        { id: 'e2', seriesId: 'ser-1', status: 'completed', startAt: at('2026-01-09T14:00:00Z') },
      ]

      expect(computeWeeklyFit(habit, events, now, NY)).toEqual({ completed: 2, target: 3 })
    })

    it('excludes occurrences of another series and standalone events', () => {
      const events = [
        { id: 'e1', seriesId: 'ser-2', status: 'completed', startAt: at('2026-01-05T14:00:00Z') },
        { id: 'ser-1', seriesId: null, status: 'completed', startAt: at('2026-01-05T14:00:00Z') },
      ]

      expect(computeWeeklyFit(habit, events, now, NY)).toEqual({ completed: 0, target: 3 })
    })

    it('excludes pending (non-completed) occurrences', () => {
      const events = [
        { id: 'e1', seriesId: 'ser-1', status: 'pending', startAt: at('2026-01-05T14:00:00Z') },
      ]

      expect(computeWeeklyFit(habit, events, now, NY)).toEqual({ completed: 0, target: 3 })
    })

    it('excludes occurrences outside the week (before start, or at/after the exclusive end)', () => {
      const events = [
        // Saturday 2026-01-03 23:59 New York.
        { id: 'e1', seriesId: 'ser-1', status: 'completed', startAt: at('2026-01-04T04:59:00Z') },
        // Sunday 2026-01-11 00:00 New York.
        { id: 'e2', seriesId: 'ser-1', status: 'completed', startAt: at('2026-01-11T05:00:00Z') },
      ]

      expect(computeWeeklyFit(habit, events, now, NY)).toEqual({ completed: 0, target: 3 })
    })

    it('excludes occurrences with a null startAt', () => {
      const events = [{ id: 'e1', seriesId: 'ser-1', status: 'completed', startAt: null }]

      expect(computeWeeklyFit(habit, events, now, NY)).toEqual({ completed: 0, target: 3 })
    })

    it("always returns the series' weeklyTarget as target, even with zero events", () => {
      expect(computeWeeklyFit(habit, [], now, NY)).toEqual({ completed: 0, target: 3 })
    })

    it('reports a null target when the series has no weekly target', () => {
      expect(computeWeeklyFit({ ...habit, weeklyTarget: null }, [], now, NY)).toEqual({
        completed: 0,
        target: null,
      })
    })
  })

  describe('the UTC week and the viewer week differ (#85)', () => {
    const habit = { id: 'ser-1', weeklyTarget: 3 }

    it('Los Angeles: a session at Sunday 01:00 UTC is still Saturday, so it counts toward that week', () => {
      // Saturday 2026-01-03 17:00 in LA; Sunday 2026-01-04 01:00 in UTC.
      const events = [
        { id: 'e1', seriesId: 'ser-1', status: 'completed', startAt: at('2026-01-04T01:00:00Z') },
      ]
      // Saturday 2026-01-03 12:00 in LA (20:00Z, also Saturday in UTC).
      const saturday = at('2026-01-03T20:00:00.000Z')

      expect(computeWeeklyFit(habit, events, saturday, LA)).toEqual({ completed: 1, target: 3 })
      expect(computeWeeklyFit(habit, events, saturday, 'UTC')).toEqual({
        completed: 0,
        target: 3,
      })
    })

    it('Tokyo: a session at Saturday 23:30 local belongs to the week that has just ended', () => {
      // Saturday 2026-01-03 23:30 in Tokyo (UTC+9) is 14:30Z, still Saturday in UTC.
      const events = [
        { id: 'e1', seriesId: 'ser-1', status: 'completed', startAt: at('2026-01-03T14:30:00Z') },
      ]
      // Sunday 2026-01-04 08:00 in Tokyo is Saturday 23:00 in UTC.
      const sundayMorning = at('2026-01-03T23:00:00.000Z')

      expect(computeWeeklyFit(habit, events, sundayMorning, TOKYO)).toEqual({
        completed: 0,
        target: 3,
      })
      expect(computeWeeklyFit(habit, events, sundayMorning, 'UTC')).toEqual({
        completed: 1,
        target: 3,
      })
    })
  })
})

describe('zonedWeekKey', () => {
  it("names the week by its Sunday in the zone, as 'YYYY-MM-DD'", () => {
    // Wednesday 2026-01-07 belongs to the week of Sunday 2026-01-04.
    expect(zonedWeekKey(at('2026-01-07T17:00:00.000Z'), 'UTC')).toBe('2026-01-04')
  })

  it('a Sunday is its own week', () => {
    expect(zonedWeekKey(at('2026-01-04T00:00:00.000Z'), 'UTC')).toBe('2026-01-04')
  })

  it('reads the day off the zone: Saturday night in New York is last week', () => {
    // Sunday 03:00 UTC is Saturday 22:00 in New York.
    expect(zonedWeekKey(at('2026-01-04T03:00:00.000Z'), NY)).toBe('2025-12-28')
    expect(zonedWeekKey(at('2026-01-04T03:00:00.000Z'), 'UTC')).toBe('2026-01-04')
  })

  it('rolls back across a month and a year', () => {
    expect(zonedWeekKey(at('2026-03-02T12:00:00.000Z'), TOKYO)).toBe('2026-03-01')
    expect(zonedWeekKey(at('2025-01-01T12:00:00.000Z'), LA)).toBe('2024-12-29')
  })

  it('a DST change inside the week keeps one key', () => {
    // US spring-forward is Sunday 2026-03-08; Saturday 2026-03-14 is the same week.
    expect(zonedWeekKey(at('2026-03-08T12:00:00.000Z'), NY)).toBe('2026-03-08')
    expect(zonedWeekKey(at('2026-03-15T03:59:00.000Z'), NY)).toBe('2026-03-08')
  })
})

describe('weeklyStreakFromCounts', () => {
  // Wednesday 2026-01-07 in UTC: this week runs Sun Jan 4 – Sat Jan 10, the
  // weeks before start Dec 28, Dec 21 and Dec 14.
  const now = at('2026-01-07T17:00:00.000Z')

  /** Completed sessions per week, keyed as the SQL count query keys them. */
  function countsOf(starts: readonly string[], timeZone = 'UTC'): Map<string, number> {
    const counts = new Map<string, number>()
    for (const iso of starts) {
      const key = zonedWeekKey(at(iso), timeZone)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }

  it('is 0 with no completed occurrences', () => {
    expect(weeklyStreakFromCounts(new Map(), 2, now, 'UTC')).toBe(0)
  })

  it('treats a stored target of 0 as 1, so the count always ends', () => {
    expect(weeklyStreakFromCounts(new Map(), 0, now, 'UTC')).toBe(0)
    expect(weeklyStreakFromCounts(countsOf(['2026-01-05T09:00:00.000Z']), 0, now, 'UTC')).toBe(1)
  })

  it('is 1 when only this week has met its target', () => {
    const counts = countsOf(['2026-01-05T09:00:00.000Z', '2026-01-06T09:00:00.000Z'])

    expect(weeklyStreakFromCounts(counts, 2, now, 'UTC')).toBe(1)
  })

  it('counts back through consecutive met weeks until the first missed one', () => {
    const counts = countsOf([
      '2026-01-05T09:00:00.000Z',
      '2025-12-29T09:00:00.000Z',
      '2025-12-22T09:00:00.000Z',
      // Dec 14–20 is missed, so Dec 7–13 no longer joins the streak.
      '2025-12-08T09:00:00.000Z',
    ])

    expect(weeklyStreakFromCounts(counts, 1, now, 'UTC')).toBe(3)
  })

  it('does not break the streak for a week still under way', () => {
    // This week has 1 of 2 so far; the two weeks before both met 2.
    const counts = countsOf([
      '2026-01-05T09:00:00.000Z',
      '2025-12-29T09:00:00.000Z',
      '2025-12-31T09:00:00.000Z',
      '2025-12-22T09:00:00.000Z',
      '2025-12-24T09:00:00.000Z',
    ])

    expect(weeklyStreakFromCounts(counts, 2, now, 'UTC')).toBe(2)
  })

  it('a week short of the target ends the streak', () => {
    const counts = countsOf([
      '2026-01-05T09:00:00.000Z',
      '2026-01-06T09:00:00.000Z',
      // Only one of two last week.
      '2025-12-29T09:00:00.000Z',
      '2025-12-22T09:00:00.000Z',
      '2025-12-23T09:00:00.000Z',
    ])

    expect(weeklyStreakFromCounts(counts, 2, now, 'UTC')).toBe(1)
  })

  it('with no target, one completed occurrence a week keeps the streak', () => {
    const counts = countsOf(['2025-12-29T09:00:00.000Z', '2025-12-22T09:00:00.000Z'])

    expect(weeklyStreakFromCounts(counts, null, now, 'UTC')).toBe(2)
  })

  it('walks back by calendar weeks across a DST change', () => {
    // US fall-back is Sunday 2025-11-02: each Monday 09:00 NY from Oct 20 to Nov 10.
    const nowNy = at('2025-11-12T17:00:00.000Z')
    const counts = countsOf(
      [
        '2025-11-10T14:00:00.000Z',
        '2025-11-03T14:00:00.000Z',
        '2025-10-27T13:00:00.000Z',
        '2025-10-20T13:00:00.000Z',
      ],
      NY,
    )

    expect(weeklyStreakFromCounts(counts, 1, nowNy, NY)).toBe(4)
  })

  it("buckets by the viewer's week, not UTC's (#85)", () => {
    // Saturday 2026-01-03 22:00 in New York is Sunday 03:00 UTC: in New York it
    // belongs to last week, which keeps a one-week streak alive mid-week.
    const instant = ['2026-01-04T03:00:00.000Z']

    expect(weeklyStreakFromCounts(countsOf(instant, NY), 1, now, NY)).toBe(1)
    // In UTC the same instant is this week's Sunday, so the streak is also 1 —
    // but last week (Dec 28 – Jan 3 UTC) is empty, so it is this week alone.
    expect(weeklyStreakFromCounts(countsOf(instant), 1, now, 'UTC')).toBe(1)
  })

  it('separates the zones when only the zone decides the week', () => {
    // Saturday 2025-12-27 22:00 NY = Sunday Dec 28 03:00 UTC; with this week
    // done too, NY sees a gap week (Dec 28 – Jan 3 NY is empty) and UTC does not.
    const starts = ['2026-01-05T09:00:00.000Z', '2025-12-28T03:00:00.000Z']

    expect(weeklyStreakFromCounts(countsOf(starts), 1, now, 'UTC')).toBe(2)
    expect(weeklyStreakFromCounts(countsOf(starts, NY), 1, now, NY)).toBe(1)
  })
})
