import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listHabits, nextSeriesStart } from '@/lib/habits'

const ORIGINAL_TZ = process.env.TZ

beforeAll(() => {
  process.env.TZ = 'America/New_York'
})

afterAll(() => {
  process.env.TZ = ORIGINAL_TZ
})

// Wednesday Jan 7 2026 (local) — the local week runs Jan 4 .. Jan 11.
const NOW = new Date(2026, 0, 7, 12, 0)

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

describe('listHabits', () => {
  it('lists tracked series only — never untracked series, occurrences or standalone events', () => {
    const habits = listHabits(
      [series(), series({ id: 'ser-sync', title: 'Team sync', tracked: false })],
      [
        event(),
        event({ id: 'evt-hike', title: 'Hike', tracked: true, weeklyTarget: 1 }),
        event({ id: 'occ-1', title: 'Run', seriesId: 'ser-run', tracked: true }),
      ],
      NOW,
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

    expect(listHabits([], kept, NOW)).toEqual([])
  })

  it('sorts habits by title, case-insensitively', () => {
    const habits = listHabits(
      [
        series({ id: 'b', title: 'yoga' }),
        series({ id: 'a', title: 'Reading' }),
        series({ id: 'c', title: 'Archery' }),
      ],
      [],
      NOW,
    )

    expect(habits.map((h) => h.title)).toEqual(['Archery', 'Reading', 'yoga'])
  })

  it("computes a series habit's this-week fit and next occurrence from its occurrences", () => {
    const [habit] = listHabits(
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
    )

    expect(habit).toMatchObject({
      fit: { completed: 1, target: 3 },
      nextStartAt: new Date(2026, 0, 9, 7),
    })
  })

  it('keeps the source row on the summary for callers to render', () => {
    const row = series()
    const [habit] = listHabits([row], [], NOW)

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
