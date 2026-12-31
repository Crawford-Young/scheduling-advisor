import { describe, expect, it } from 'vitest'
import { eventRowDb, seriesRowDb } from '../../../tests/mocks/events-table-fixtures'
import { toEventGroups, toSeriesActionsRow, type EventsListRowData } from './event-table-rows'
import type { EventTableData, EventTableEntry, SeriesWeekCount } from '@/server/queries/event-table'
import type { ImportedTargets } from '@/lib/google-import'

// Monday 7 Dec 2026, noon UTC: the week runs Sun 6 Dec – Sat 12 Dec.
const NOW = new Date('2026-12-07T12:00:00.000Z')

const NO_IMPORT: ImportedTargets = {
  eventIds: new Set(),
  keptEventIds: new Set(),
  seriesIds: new Set(),
  unfixedSeriesIds: new Set(),
}

function tableData(patch: Partial<EventTableData> = {}): EventTableData {
  return {
    upcoming: { entries: [], count: 0 },
    recurring: { entries: [], count: 0 },
    past: { entries: [], count: 0 },
    weekCounts: [],
    sessionCounts: [],
    weekZone: 'UTC',
    ...patch,
  }
}

/** Rows of a Past group holding `entries` (Past takes both kinds), built at NOW in UTC. */
function pastRows(
  entries: readonly EventTableEntry[],
  imported: ImportedTargets = NO_IMPORT,
  labels: Readonly<Record<string, readonly { id: string; title: string }[]>> = {},
): EventsListRowData[] {
  const data = tableData({ past: { entries, count: entries.length } })
  return [...toEventGroups(data, NOW, labels, imported).past.rows]
}

/** A week's completed sessions; `trackedCount` of them done while tracked (all, by default). */
function week(
  seriesId: string,
  weekKey: string,
  count: number,
  trackedCount = count,
): SeriesWeekCount {
  return { seriesId, week: weekKey, count, trackedCount }
}

describe('session counts', () => {
  it('adds up each series’ counts, its merged members’ included, and none is zero', () => {
    const data = tableData({
      past: {
        entries: [
          {
            kind: 'series',
            series: seriesRowDb({ id: 'ser-1' }),
            nextStart: null,
            nextAllDayEnd: null,
          },
          {
            kind: 'series',
            series: seriesRowDb({ id: 'ser-2' }),
            nextStart: null,
            nextAllDayEnd: null,
          },
        ],
        count: 2,
      },
      sessionCounts: [
        { seriesId: 'ser-1', upcoming: 3, past: 4 },
        { seriesId: 'ser-1', upcoming: 0, past: 5 },
      ],
    })

    const rows = toEventGroups(data, NOW, {}, NO_IMPORT).past.rows

    expect(rows).toMatchObject([
      { upcomingCount: 3, pastCount: 9 },
      { upcomingCount: 0, pastCount: 0 },
    ])
  })
})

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

  // cybond-specs#46: the edit dialog's "Per day" section is seeded from the stored list.
  it("carries the series' per-day fields", () => {
    const dayVariants = [{ weekday: 1, title: 'Legs', startMinutes: 420 }]
    expect(
      toSeriesActionsRow(seriesRowDb({ dayVariants }), NO_IMPORT.seriesIds).dayVariants,
    ).toEqual(dayVariants)
    expect(toSeriesActionsRow(seriesRowDb(), NO_IMPORT.seriesIds).dayVariants).toEqual([])
  })

  // cybond-specs#58: the edit dialog's extra times are seeded from the stored list.
  it("carries the series' extra times a day", () => {
    const slots = [{ slot: 1, startMinutes: 1080, durationMin: 45 }]
    expect(toSeriesActionsRow(seriesRowDb({ slots }), NO_IMPORT.seriesIds).slots).toEqual(slots)
    expect(toSeriesActionsRow(seriesRowDb(), NO_IMPORT.seriesIds).slots).toEqual([])
  })

  it('keeps a series with no end date open-ended', () => {
    expect(toSeriesActionsRow(seriesRowDb({ until: null }), NO_IMPORT.seriesIds).until).toBeNull()
  })
})

describe('toEventGroups', () => {
  it('keeps each group, its order and its count; a group may hold more than it shows', () => {
    const groups = toEventGroups(
      tableData({
        upcoming: {
          entries: [
            { kind: 'event', event: eventRowDb({ id: 'evt-1' }) },
            { kind: 'event', event: eventRowDb({ id: 'evt-2' }) },
          ],
          count: 340,
        },
        recurring: {
          entries: [
            {
              kind: 'series',
              series: seriesRowDb({ id: 'ser-1' }),
              nextStart: null,
              nextAllDayEnd: null,
            },
          ],
          count: 1,
        },
        past: { entries: [], count: 4 },
      }),
      NOW,
      {},
      NO_IMPORT,
    )

    expect(groups.upcoming.count).toBe(340)
    expect(groups.upcoming.rows.map((row) => row.kind === 'event' && row.event.id)).toEqual([
      'evt-1',
      'evt-2',
    ])
    expect(groups.recurring).toMatchObject({ count: 1, rows: [{ kind: 'series' }] })
    expect(groups.past).toEqual({ rows: [], count: 4 })
  })

  it('serializes a one-off row', () => {
    const [row] = pastRows([{ kind: 'event', event: eventRowDb({ id: 'evt-1', tracked: true }) }])
    expect(row).toMatchObject({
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
    const [row] = pastRows([{ kind: 'event', event: eventRowDb({ startAt: null, endAt: null }) }])
    expect(row).toMatchObject({ event: { startAt: null, endAt: null } })
  })

  it("reads a series' sessions this week, its streak and its next start from the query", () => {
    const groups = toEventGroups(
      tableData({
        recurring: {
          entries: [
            {
              kind: 'series',
              series: seriesRowDb({ weeklyTarget: 2 }),
              nextStart: new Date('2026-12-09T07:00:00.000Z'),
              nextAllDayEnd: new Date('2026-12-10T06:59:00.000Z'),
            },
          ],
          count: 1,
        },
        weekCounts: [
          // This week (Sun 6 Dec) and last week both met two.
          week('ser-1', '2026-12-06', 2),
          week('ser-1', '2026-11-29', 2),
          // Another series' sessions never count here.
          week('ser-2', '2026-11-22', 5),
        ],
      }),
      NOW,
      {},
      NO_IMPORT,
    )
    expect(groups.recurring.rows[0]).toMatchObject({
      kind: 'series',
      completedThisWeek: 2,
      streak: 2,
      nextStartIso: '2026-12-09T07:00:00.000Z',
      nextAllDayEndIso: '2026-12-10T06:59:00.000Z',
    })
  })

  it('counts this week for an untracked series too, but its streak only from tracked sessions (#798)', () => {
    const groups = toEventGroups(
      tableData({
        past: {
          entries: [
            {
              kind: 'series',
              series: seriesRowDb({ tracked: false, weeklyTarget: null }),
              nextStart: null,
              nextAllDayEnd: null,
            },
          ],
          count: 1,
        },
        weekCounts: [
          // This week's one session was done untracked; last week's two were tracked.
          week('ser-1', '2026-12-06', 1, 0),
          week('ser-1', '2026-11-29', 2, 2),
          // Two weeks back, done untracked only: it ends the streak.
          week('ser-1', '2026-11-22', 1, 0),
          week('ser-1', '2026-11-15', 1, 1),
        ],
      }),
      NOW,
      {},
      NO_IMPORT,
    )
    expect(groups.past.rows[0]).toMatchObject({
      completedThisWeek: 1,
      streak: 1,
      nextStartIso: null,
    })
  })

  it('gives each series row the goals it works toward, and none to an unlinked one', () => {
    const marathon = { id: 'goal-1', title: 'Run a marathon' }
    const rows = pastRows(
      [
        {
          kind: 'series',
          series: seriesRowDb({ id: 'ser-1' }),
          nextStart: null,
          nextAllDayEnd: null,
        },
        {
          kind: 'series',
          series: seriesRowDb({ id: 'ser-2' }),
          nextStart: null,
          nextAllDayEnd: null,
        },
        { kind: 'event', event: eventRowDb() },
      ],
      NO_IMPORT,
      { 'ser-1': [marathon] },
    )
    expect(rows[0]).toMatchObject({ kind: 'series', goals: [marathon] })
    expect(rows[1]).toMatchObject({ kind: 'series', goals: [] })
    expect(rows[2]).not.toHaveProperty('goals')
  })

  it('gives a merged series the merge it can still undo, and no other row one', () => {
    const groups = toEventGroups(
      tableData({
        past: {
          entries: [
            {
              kind: 'series',
              series: seriesRowDb({ id: 'ser-merged' }),
              nextStart: null,
              nextAllDayEnd: null,
            },
            {
              kind: 'series',
              series: seriesRowDb({ id: 'ser-2' }),
              nextStart: null,
              nextAllDayEnd: null,
            },
            { kind: 'event', event: eventRowDb() },
          ],
          count: 3,
        },
      }),
      NOW,
      {},
      NO_IMPORT,
      new Map([['ser-merged', 'merge-1']]),
    )
    const [merged, other, oneOff] = groups.past.rows
    expect(merged).toMatchObject({ kind: 'series', undoMergeId: 'merge-1' })
    expect(other).toMatchObject({ kind: 'series', undoMergeId: null })
    expect(oneOff).not.toHaveProperty('undoMergeId')
    // Without the map, as the ?edit= deep link and older callers build rows, nothing is undoable.
    expect(
      pastRows([
        { kind: 'series', series: seriesRowDb(), nextStart: null, nextAllDayEnd: null },
      ])[0],
    ).toMatchObject({ undoMergeId: null })
  })

  it('marks the merged series whose Undo a change closed, and no other row', () => {
    const entries = ['ser-changed', 'ser-other'].map((id) => ({
      kind: 'series' as const,
      series: seriesRowDb({ id }),
      nextStart: null,
      nextAllDayEnd: null,
    }))
    const groups = toEventGroups(
      tableData({ past: { entries, count: 2 } }),
      new Date('2026-12-09T12:00:00.000Z'),
      {},
      NO_IMPORT,
      undefined,
      new Set(['ser-changed']),
    )
    expect(groups.past.rows.map((row) => row.kind === 'series' && row.undoClosed)).toEqual([
      true,
      false,
    ])
  })

  it('reads "this week" in the zone the counts were keyed in, not UTC', () => {
    // Sat 12 Dec 23:30 in Los Angeles is already Sunday the 13th in UTC.
    const lateSaturday = new Date('2026-12-13T07:30:00.000Z')
    const groups = toEventGroups(
      tableData({
        recurring: {
          entries: [
            { kind: 'series', series: seriesRowDb(), nextStart: null, nextAllDayEnd: null },
          ],
          count: 1,
        },
        weekCounts: [week('ser-1', '2026-12-06', 1)],
        weekZone: 'America/Los_Angeles',
      }),
      lateSaturday,
      {},
      NO_IMPORT,
    )
    expect(groups.recurring.rows[0]).toMatchObject({ completedThisWeek: 1 })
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
    return pastRows([{ kind: 'event', event: eventRowDb(event) }], IMPORTED)[0]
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
    const rows = pastRows(
      [
        {
          kind: 'series',
          series: seriesRowDb({ id: 'ser-g' }),
          nextStart: null,
          nextAllDayEnd: null,
        },
        {
          kind: 'series',
          series: seriesRowDb({ id: 'ser-g-fixed', fixed: true }),
          nextStart: null,
          nextAllDayEnd: null,
        },
        {
          kind: 'series',
          series: seriesRowDb({ id: 'ser-own' }),
          nextStart: null,
          nextAllDayEnd: null,
        },
      ],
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

describe('toEventGroups — the clock a series is on', () => {
  function zoneNoteOf(
    timeZone: string | null,
    weekZone: string,
    nextStart: Date | null = new Date('2026-12-09T15:00:00.000Z'),
    nextAllDayEnd: Date | null = null,
  ): string | null {
    const series = seriesRowDb({ timeZone })
    const entry = { kind: 'series' as const, series, nextStart, nextAllDayEnd }
    const data = tableData({ weekZone, recurring: { entries: [entry], count: 1 } })
    const groups = toEventGroups(data, NOW, {}, NO_IMPORT)
    const row = groups.recurring.rows[0]!
    return row.kind === 'series' ? row.zoneNote : 'not a series'
  }

  it('names it when the viewer’s clock differs', () => {
    expect(zoneNoteOf('America/Los_Angeles', 'Europe/Paris')).toBe('Los Angeles time')
    expect(zoneNoteOf(null, 'Europe/Paris')).toBe('UTC time')
  })

  it('stays silent for the viewer’s own zone', () => {
    expect(zoneNoteOf('Europe/Paris', 'Europe/Paris')).toBeNull()
  })

  it('still names it when the next session is all-day: the row prints the series’ times', () => {
    const start = new Date('2026-12-09T08:00:00.000Z')
    const end = new Date('2026-12-10T08:00:00.000Z')
    expect(zoneNoteOf('America/Los_Angeles', 'Europe/Paris', start, end)).toBe('Los Angeles time')
  })

  it('compares the clocks at the next session, or now when none is ahead', () => {
    // Phoenix and Denver share a clock in winter only.
    const summer = new Date('2027-07-07T15:00:00.000Z')
    expect(zoneNoteOf('America/Phoenix', 'America/Denver', summer)).toBe('Phoenix time')
    expect(zoneNoteOf('America/Phoenix', 'America/Denver', null)).toBeNull()
  })
})
