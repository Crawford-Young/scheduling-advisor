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
  it('lists tracked series and tracked standalone events, never untracked rows or occurrences', () => {
    const habits = listHabits(
      [series(), series({ id: 'ser-sync', title: 'Team sync', tracked: false })],
      [
        event(),
        event({ id: 'evt-hike', title: 'Hike', tracked: true, weeklyTarget: 1 }),
        event({ id: 'occ-1', title: 'Run', seriesId: 'ser-run', tracked: true }),
      ],
      NOW,
    )

    expect(habits.map((h) => [h.kind, h.id])).toEqual([
      ['event', 'evt-hike'],
      ['series', 'ser-run'],
    ])
  })

  it('sorts habits by title, case-insensitively', () => {
    const habits = listHabits(
      [series({ id: 'b', title: 'yoga' }), series({ id: 'a', title: 'Reading' })],
      [event({ id: 'c', title: 'Archery', tracked: true })],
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
      kind: 'series',
      fit: { completed: 1, target: 3 },
      nextStartAt: new Date(2026, 0, 9, 7),
    })
  })

  it('gives a standalone habit its own fit and a next start only when it is still ahead', () => {
    const ahead = listHabits([], [event({ tracked: true, weeklyTarget: 2 })], NOW)[0]
    const done = listHabits(
      [],
      [
        event({
          tracked: true,
          weeklyTarget: 2,
          status: 'completed',
          startAt: new Date(2026, 0, 6, 9),
        }),
      ],
      NOW,
    )[0]

    expect(ahead).toMatchObject({
      kind: 'event',
      fit: { completed: 0, target: 2 },
      nextStartAt: new Date(2026, 0, 8, 9),
    })
    expect(done).toMatchObject({ fit: { completed: 1, target: 2 }, nextStartAt: null })
  })

  it('keeps the source row on the summary for callers to render', () => {
    const row = series()
    const [habit] = listHabits([row], [], NOW)

    expect(habit).toMatchObject({ kind: 'series', series: row, nextStartAt: null })
  })

  it('treats an unscheduled standalone habit as having no next start', () => {
    const [habit] = listHabits([], [event({ tracked: true, startAt: null })], NOW)

    expect(habit).toMatchObject({ kind: 'event', nextStartAt: null })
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
