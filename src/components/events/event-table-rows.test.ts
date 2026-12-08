import { describe, expect, it } from 'vitest'
import { eventRowDb, seriesRowDb } from '../../../tests/mocks/events-table-fixtures'
import { toEventsTableRows, toSeriesActionsRow } from './event-table-rows'
import type { SeriesOccurrence } from '@/server/queries/event-table'

// Monday 7 Dec 2026, noon UTC: the week runs Sun 6 Dec – Sat 12 Dec.
const NOW = new Date('2026-12-07T12:00:00.000Z')

function occurrence(
  id: string,
  startAt: string | null,
  status: 'pending' | 'completed',
  seriesId = 'ser-1',
): SeriesOccurrence {
  return { id, seriesId, startAt: startAt === null ? null : new Date(startAt), status }
}

describe('toSeriesActionsRow', () => {
  it('serializes the series for the edit dialog: ISO until, parsed details', () => {
    const row = toSeriesActionsRow(
      seriesRowDb({
        until: new Date('2027-01-31T23:59:59.999Z'),
        details: [{ kind: 'note', id: 'n1', text: 'Warm up', shared: false }],
        remindMinutesBefore: 10,
      }),
    )
    expect(row).toMatchObject({
      id: 'ser-1',
      title: 'Morning run',
      tracked: true,
      weeklyTarget: 3,
      freq: 'weekly',
      weekdays: [1, 3, 5],
      until: '2027-01-31T23:59:59.999Z',
      details: [{ kind: 'note', id: 'n1', text: 'Warm up', shared: false }],
      remindMinutesBefore: 10,
    })
    expect(row).not.toHaveProperty('userId')
  })

  it('keeps a series with no end date open-ended', () => {
    expect(toSeriesActionsRow(seriesRowDb({ until: null })).until).toBeNull()
  })
})

describe('toEventsTableRows', () => {
  it('keeps the page order and shape of mixed series and one-off rows', () => {
    const rows = toEventsTableRows(
      {
        entries: [
          { kind: 'event', event: eventRowDb({ id: 'evt-1', tracked: true }) },
          { kind: 'series', series: seriesRowDb({ id: 'ser-1' }) },
        ],
        occurrences: [],
      },
      NOW,
      'UTC',
      {},
    )
    expect(rows.map((row) => row.kind)).toEqual(['event', 'series'])
    expect(rows[0]).toMatchObject({
      kind: 'event',
      tracked: true,
      event: {
        id: 'evt-1',
        title: 'Dentist',
        startAt: '2026-12-09T15:00:00.000Z',
        endAt: '2026-12-09T16:00:00.000Z',
        status: 'pending',
      },
    })
  })

  it('gives a one-off with no time null instants', () => {
    const [row] = toEventsTableRows(
      {
        entries: [{ kind: 'event', event: eventRowDb({ startAt: null, endAt: null }) }],
        occurrences: [],
      },
      NOW,
      'UTC',
      {},
    )
    expect(row).toMatchObject({ event: { startAt: null, endAt: null } })
  })

  it("counts a series' completed sessions this week, its streak and its next start", () => {
    const [row] = toEventsTableRows(
      {
        entries: [{ kind: 'series', series: seriesRowDb({ weeklyTarget: 2 }) }],
        occurrences: [
          // This week: two done, one still to come.
          occurrence('a', '2026-12-06T07:00:00.000Z', 'completed'),
          occurrence('b', '2026-12-07T07:00:00.000Z', 'completed'),
          occurrence('c', '2026-12-09T07:00:00.000Z', 'pending'),
          occurrence('d', '2026-12-11T07:00:00.000Z', 'pending'),
          // Last week: target met too, so the streak is two weeks.
          occurrence('e', '2026-11-30T07:00:00.000Z', 'completed'),
          occurrence('f', '2026-12-02T07:00:00.000Z', 'completed'),
          // Another series' session never counts here.
          occurrence('g', '2026-12-07T08:00:00.000Z', 'completed', 'ser-2'),
        ],
      },
      NOW,
      'UTC',
      {},
    )
    expect(row).toMatchObject({
      kind: 'series',
      completedThisWeek: 2,
      streak: 2,
      nextStartIso: '2026-12-09T07:00:00.000Z',
    })
  })

  it('computes progress for an untracked series too, so turning tracking on shows it at once', () => {
    const [row] = toEventsTableRows(
      {
        entries: [{ kind: 'series', series: seriesRowDb({ tracked: false, weeklyTarget: null }) }],
        occurrences: [occurrence('a', '2026-12-07T07:00:00.000Z', 'completed')],
      },
      NOW,
      'UTC',
      {},
    )
    expect(row).toMatchObject({ completedThisWeek: 1, streak: 1, nextStartIso: null })
  })

  it('gives each series row the goals it works toward, and none to an unlinked one', () => {
    const marathon = { id: 'goal-1', title: 'Run a marathon' }
    const rows = toEventsTableRows(
      {
        entries: [
          { kind: 'series', series: seriesRowDb({ id: 'ser-1' }) },
          { kind: 'series', series: seriesRowDb({ id: 'ser-2' }) },
          { kind: 'event', event: eventRowDb() },
        ],
        occurrences: [],
      },
      NOW,
      'UTC',
      { 'ser-1': [marathon] },
    )
    expect(rows[0]).toMatchObject({ kind: 'series', goals: [marathon] })
    expect(rows[1]).toMatchObject({ kind: 'series', goals: [] })
    expect(rows[2]).not.toHaveProperty('goals')
  })

  it('reads "this week" in the viewer\'s zone, not UTC', () => {
    // Sat 12 Dec 23:30 in Los Angeles is already Sunday the 13th in UTC.
    const lateSaturday = new Date('2026-12-13T07:30:00.000Z')
    const [row] = toEventsTableRows(
      {
        entries: [{ kind: 'series', series: seriesRowDb() }],
        occurrences: [occurrence('a', '2026-12-12T18:00:00.000Z', 'completed')],
      },
      lateSaturday,
      'America/Los_Angeles',
      {},
    )
    expect(row).toMatchObject({ completedThisWeek: 1 })
  })
})
