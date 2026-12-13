import { describe, expect, it } from 'vitest'
import { eventRowDb, seriesRowDb } from '../../../tests/mocks/events-table-fixtures'
import { toEventsTableRows, toSeriesActionsRow } from './event-table-rows'
import type { SeriesOccurrence } from '@/server/queries/event-table'
import type { ImportedTargets } from '@/lib/google-import'

// Monday 7 Dec 2026, noon UTC: the week runs Sun 6 Dec – Sat 12 Dec.
const NOW = new Date('2026-12-07T12:00:00.000Z')

const NO_IMPORT: ImportedTargets = {
  eventIds: new Set(),
  keptEventIds: new Set(),
  seriesIds: new Set(),
  unfixedSeriesIds: new Set(),
}

function occurrence(
  id: string,
  startAt: string | null,
  status: 'pending' | 'completed',
  seriesId = 'ser-1',
  tracked = true,
): SeriesOccurrence {
  return { id, seriesId, startAt: startAt === null ? null : new Date(startAt), status, tracked }
}

describe('toSeriesActionsRow', () => {
  it('serializes the series for the edit dialog: ISO until, parsed details', () => {
    const row = toSeriesActionsRow(
      seriesRowDb({
        until: new Date('2027-01-31T23:59:59.999Z'),
        details: [{ kind: 'note', id: 'n1', text: 'Warm up', shared: false }],
        remindMinutesBefore: 10,
      }),
      NO_IMPORT.seriesIds,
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

  // #758: the edit dialog seeds its "Uses gear" switch from the owner's own series row.
  it('carries the series Uses gear mark', () => {
    expect(toSeriesActionsRow(seriesRowDb({ usesGear: true }), NO_IMPORT.seriesIds).usesGear).toBe(
      true,
    )
    expect(toSeriesActionsRow(seriesRowDb(), NO_IMPORT.seriesIds).usesGear).toBe(false)
  })

  it('keeps a series with no end date open-ended', () => {
    expect(toSeriesActionsRow(seriesRowDb({ until: null }), NO_IMPORT.seriesIds).until).toBeNull()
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
      NO_IMPORT,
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
      NO_IMPORT,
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
      NO_IMPORT,
    )
    expect(row).toMatchObject({
      kind: 'series',
      completedThisWeek: 2,
      streak: 2,
      nextStartIso: '2026-12-09T07:00:00.000Z',
    })
  })

  it('counts this week for an untracked series too, but its streak only from tracked sessions (#798)', () => {
    const [row] = toEventsTableRows(
      {
        entries: [{ kind: 'series', series: seriesRowDb({ tracked: false, weeklyTarget: null }) }],
        occurrences: [occurrence('a', '2026-12-07T07:00:00.000Z', 'completed', 'ser-1', false)],
      },
      NOW,
      'UTC',
      {},
      NO_IMPORT,
    )
    expect(row).toMatchObject({ completedThisWeek: 1, streak: 0, nextStartIso: null })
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
      NO_IMPORT,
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
      NO_IMPORT,
    )
    expect(row).toMatchObject({ completedThisWeek: 1 })
  })
})

// scheduling-advisor#444: only a boolean per row crosses to the client, and it
// is true only where a Google change would rewrite the row.
describe('the imported flag', () => {
  const IMPORTED: ImportedTargets = {
    eventIds: new Set(['evt-g']),
    keptEventIds: new Set(),
    seriesIds: new Set(['ser-g', 'ser-g-fixed']),
    unfixedSeriesIds: new Set(['ser-g']),
  }

  function eventRow(event: Parameters<typeof eventRowDb>[0]): unknown {
    const [row] = toEventsTableRows(
      { entries: [{ kind: 'event', event: eventRowDb(event) }], occurrences: [] },
      NOW,
      'UTC',
      {},
      IMPORTED,
    )
    return row
  }

  it('marks an upcoming pending one-off that an active link points at', () => {
    // The fixture event starts Wed 9 Dec, two days after NOW.
    expect(eventRow({ id: 'evt-g' })).toMatchObject({ event: { id: 'evt-g', imported: true } })
  })

  it('leaves a one-off with no link unmarked', () => {
    expect(eventRow({ id: 'evt-own' })).toMatchObject({ event: { imported: false } })
  })

  it('leaves a linked one-off unmarked once it is past, completed or has no time', () => {
    const past = new Date('2026-12-07T11:00:00.000Z')
    expect(eventRow({ id: 'evt-g', startAt: past })).toMatchObject({ event: { imported: false } })
    expect(eventRow({ id: 'evt-g', status: 'completed' })).toMatchObject({
      event: { imported: false },
    })
    expect(eventRow({ id: 'evt-g', startAt: null, endAt: null })).toMatchObject({
      event: { imported: false },
    })
  })

  it('marks a linked one-off that is fixed too: the dialog reads its live Fixed switch', () => {
    expect(eventRow({ id: 'evt-g', fixed: true })).toMatchObject({
      event: { imported: true, fixed: true },
    })
  })

  it('marks an imported series row, fixed or not, and leaves the person’s own unmarked', () => {
    const rows = toEventsTableRows(
      {
        entries: [
          { kind: 'series', series: seriesRowDb({ id: 'ser-g' }) },
          { kind: 'series', series: seriesRowDb({ id: 'ser-g-fixed', fixed: true }) },
          { kind: 'series', series: seriesRowDb({ id: 'ser-own' }) },
        ],
        occurrences: [],
      },
      NOW,
      'UTC',
      {},
      IMPORTED,
    )
    expect(rows.map((row) => row.kind === 'series' && row.series.imported)).toEqual([
      true,
      true,
      false,
    ])
  })

  it('marks the ?edit= deep link’s series from the same set', () => {
    expect(toSeriesActionsRow(seriesRowDb({ id: 'ser-g' }), IMPORTED.seriesIds).imported).toBe(true)
    expect(toSeriesActionsRow(seriesRowDb({ id: 'ser-own' }), IMPORTED.seriesIds).imported).toBe(
      false,
    )
  })

  it('carries no id of the import across: the row holds the boolean only', () => {
    const row = eventRow({ id: 'evt-g' })
    expect(JSON.stringify(row)).not.toMatch(/eventIds|seriesIds|google/i)
  })
})
