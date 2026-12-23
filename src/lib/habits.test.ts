import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listTrackedSeries, nextSeriesStart } from '@/lib/habits'

const ORIGINAL_TZ = process.env.TZ

beforeAll(() => {
  process.env.TZ = 'America/New_York'
})

afterAll(() => {
  if (ORIGINAL_TZ === undefined) delete process.env.TZ
  else process.env.TZ = ORIGINAL_TZ
})

// Wednesday Jan 7 2026 (local) — the local week runs Jan 4 .. Jan 11. The
// viewer zone passed to listTrackedSeries is the pinned host zone, so the local
// Date constructors below read as that viewer's wall clock.
const NOW = new Date(2026, 0, 7, 12, 0)
const ZONE = 'America/New_York'

function series(overrides: Record<string, unknown> = {}) {
  return {
    id: 'ser-run',
    title: 'Run',
    tracked: true,
    weeklyTarget: 3,
    freq: 'weekly' as const,
    weekdays: [1, 3, 5],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 420,
    durationMin: 30,
    until: null,
    ...overrides,
  }
}

function event(overrides: Record<string, unknown> = {}) {
  return {
    id: 'evt-1',
    title: 'Dentist',
    seriesId: null as string | null,
    tracked: false,
    weeklyTarget: null as number | null,
    status: 'pending',
    startAt: new Date(2026, 0, 8, 9, 0) as Date | null,
    ...overrides,
  }
}

describe('listTrackedSeries', () => {
  it('lists tracked series only — never untracked series, occurrences or standalone events', () => {
    const habits = listTrackedSeries(
      [series(), series({ id: 'ser-sync', title: 'Team sync', tracked: false })],
      [
        event(),
        event({ id: 'evt-hike', title: 'Hike', tracked: true, weeklyTarget: 1 }),
        event({ id: 'occ-1', title: 'Run', seriesId: 'ser-run', tracked: true }),
      ],
      NOW,
      ZONE,
    )

    expect(habits.map((h) => h.id)).toEqual(['ser-run'])
  })

  // Regression (director decision: a habit is a tracked SERIES). Deleting a
  // tracked series with "keep events" leaves its occurrences tracked with
  // seriesId = null; they must not each turn into a habit of their own.
  it('turns the kept, still-tracked occurrences of a deleted series into zero habits', () => {
    const kept = [
      event({ id: 'k1', title: 'Run', tracked: true, weeklyTarget: 3, seriesId: null }),
      event({ id: 'k2', title: 'Run', tracked: true, weeklyTarget: 3, seriesId: null }),
    ]

    expect(listTrackedSeries([], kept, NOW, ZONE)).toEqual([])
  })

  it('sorts habits by title, case-insensitively', () => {
    const habits = listTrackedSeries(
      [
        series({ id: 'b', title: 'yoga' }),
        series({ id: 'a', title: 'Reading' }),
        series({ id: 'c', title: 'Archery' }),
      ],
      [],
      NOW,
      ZONE,
    )

    expect(habits.map((h) => h.title)).toEqual(['Archery', 'Reading', 'yoga'])
  })

  it("computes a series habit's this-week fit and next occurrence from its occurrences", () => {
    const [habit] = listTrackedSeries(
      [series()],
      [
        event({
          id: 'o1',
          seriesId: 'ser-run',
          status: 'completed',
          startAt: new Date(2026, 0, 5),
        }),
        event({ id: 'o2', seriesId: 'ser-run', startAt: new Date(2026, 0, 9, 7) }),
        event({ id: 'o3', seriesId: 'ser-run', startAt: new Date(2026, 0, 12, 7) }),
        event({ id: 'o0', seriesId: 'ser-run', startAt: new Date(2026, 0, 2, 7) }),
      ],
      NOW,
      ZONE,
    )

    expect(habit).toMatchObject({
      fit: { completed: 1, target: 3 },
      nextStartAt: new Date(2026, 0, 9, 7),
    })
  })

  it('rolls a merged-away series up into the one it merged into, and lists only that one', () => {
    const habits = listTrackedSeries(
      [
        series({ id: 'ser-gym', title: 'Gym', mergedIntoId: null }),
        series({ id: 'ser-legs', title: 'Gym legs', mergedIntoId: 'ser-gym' }),
      ],
      [
        event({
          id: 'p1',
          seriesId: 'ser-legs',
          status: 'completed',
          startAt: new Date(2026, 0, 5),
        }),
        event({
          id: 'p2',
          seriesId: 'ser-gym',
          status: 'completed',
          startAt: new Date(2026, 0, 6),
        }),
        event({ id: 'f1', seriesId: 'ser-legs', startAt: new Date(2026, 0, 8, 7) }),
      ],
      NOW,
      ZONE,
    )

    expect(habits.map((habit) => habit.id)).toEqual(['ser-gym'])
    expect(habits[0]).toMatchObject({
      fit: { completed: 2 },
      nextStartAt: new Date(2026, 0, 8, 7),
    })
  })

  it('counts the week in the viewer zone it is given, not the host zone', () => {
    // Saturday Jan 10 22:00 in New York is already Sunday Jan 11 in Tokyo,
    // which opens the next Tokyo week.
    const done = event({
      id: 'o1',
      seriesId: 'ser-run',
      status: 'completed',
      startAt: new Date('2026-01-11T03:00:00.000Z'),
    })

    expect(listTrackedSeries([series()], [done], NOW, ZONE)[0]!.fit.completed).toBe(1)
    expect(listTrackedSeries([series()], [done], NOW, 'Asia/Tokyo')[0]!.fit.completed).toBe(0)
  })

  it('keeps the source row on the summary for callers to render', () => {
    const row = series()
    const [habit] = listTrackedSeries([row], [], NOW, ZONE)

    expect(habit).toEqual({
      id: 'ser-run',
      title: 'Run',
      series: row,
      fit: { completed: 0, target: 3 },
      nextStartAt: null,
    })
  })
})

describe('nextSeriesStart', () => {
  it('returns the earliest strictly-future occurrence of that series only', () => {
    const events = [
      event({ seriesId: 'ser-a', startAt: new Date(2026, 0, 10) }),
      event({ seriesId: 'ser-a', startAt: new Date(2026, 0, 8) }),
      event({ seriesId: 'ser-b', startAt: new Date(2026, 0, 7, 13) }),
      event({ seriesId: 'ser-a', startAt: NOW }),
      event({ seriesId: 'ser-a', startAt: null }),
    ]

    expect(nextSeriesStart('ser-a', events, NOW)).toEqual(new Date(2026, 0, 8))
    expect(nextSeriesStart('ser-c', events, NOW)).toBeNull()
  })
})
