import { beforeEach, describe, expect, it, vi } from 'vitest'

const proxy = vi.hoisted(() => ({
  calls: [] as { sql: string; params: unknown[] }[],
  rows: [] as unknown[][],
}))
vi.mock('server-only', () => ({}))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return {
    db: drizzle(async (sql: string, params: unknown[]) => {
      proxy.calls.push({ sql, params })
      return { rows: proxy.rows }
    }),
  }
})

import { eq } from 'drizzle-orm'
import { events } from '@/db/schema'
import { rearmedReminderSentAt } from '@/server/reminder-rearm'
import { keepRemindedRows, rewrittenRow, type PlannedRow } from '@/server/reminder-rows'

const NOW = new Date('2026-01-05T09:55:00.000Z')
const SERIES = 'series-1'
const REMOVED = eq(events.seriesId, SERIES)

function planned(startAt: string, values: Partial<PlannedRow> = {}): PlannedRow {
  const start = new Date(startAt)
  return {
    userId: 'user-a',
    seriesId: SERIES,
    title: 'Gym',
    startAt: start,
    endAt: new Date(start.getTime() + 30 * 60_000),
    status: 'pending',
    remindMinutesBefore: 10,
    ...values,
  }
}

/** The stored rows' title: not the planned ones', as after one is renamed alone. */
const STORED_TITLE = 'Gym with Ana'

/** A stored row as the read answers it: id, series, start, lead, slot, title. */
function stored(id: string, startAt: string, lead: number | null = 10, series = SERIES, slot = 0) {
  return [id, series, startAt, lead, slot, STORED_TITLE]
}

beforeEach(() => {
  proxy.calls.length = 0
  proxy.rows = []
})

describe('keepRemindedRows', () => {
  const TEN = '2026-01-05T10:00:00.000Z'

  it('matches a planned row to the stored row of its series, start and lead, and tells its title', async () => {
    const [ten, eleven] = [planned(TEN), planned('2026-01-05T10:15:00.000Z')]
    proxy.rows = [stored('row-ten', TEN)]

    const result = await keepRemindedRows([ten!, eleven!], REMOVED, NOW)

    expect(result).toEqual({
      kept: [{ id: 'row-ten', title: STORED_TITLE, row: ten }],
      inserts: [eleven],
    })
  })

  it.each([
    ['start', stored('row', '2026-01-05T10:01:00.000Z')],
    ['lead', stored('row', TEN, 30)],
    ['series', stored('row', TEN, 10, 'series-2')],
  ])('inserts a planned row anew when the stored one has another %s', async (_what, row) => {
    const ten = planned(TEN)
    proxy.rows = [row]

    await expect(keepRemindedRows([ten], REMOVED, NOW)).resolves.toEqual({
      kept: [],
      inserts: [ten],
    })
  })

  // An RDATE or override row the calendar sync inserts: its link names its own id.
  it('inserts a row with no lead, even over a stored one another series’ lookup found', async () => {
    const reminded = planned(TEN)
    const rdate = planned(TEN, {
      id: 'rdate',
      seriesId: 'series-2',
      remindMinutesBefore: undefined,
    })
    proxy.rows = [stored('row', TEN), stored('stands-there', TEN, null, 'series-2')]

    await expect(keepRemindedRows([reminded, rdate], REMOVED, NOW)).resolves.toEqual({
      kept: [{ id: 'row', title: STORED_TITLE, row: reminded }],
      inserts: [rdate],
    })
  })

  it('keeps the first of two stored rows at one start, and asks for the reminded one first', async () => {
    proxy.rows = [stored('reminded', TEN), stored('moved-there', TEN)]

    const { kept } = await keepRemindedRows([planned(TEN)], REMOVED, NOW)

    expect(kept.map((row) => row.id)).toEqual(['reminded'])
    expect(proxy.calls).toHaveLength(1)
    expect(proxy.calls[0]!.sql).toMatch(
      /where \("events"\."series_id" = \$1 and "events"\."start_at" in \(\$2\)\) order by "events"\."reminder_sent_at" asc/,
    )
    expect(proxy.calls[0]!.params).toEqual([SERIES, TEN])
  })

  it('takes a row of its own time, else of one the rebuild removes, never of one that stays', async () => {
    proxy.rows = [stored('other', TEN, 10, SERIES, 1), stored('own', TEN)]
    const row = planned(TEN)
    const own = await keepRemindedRows([row], REMOVED, NOW)
    expect(own.kept.map(({ id }) => id)).toEqual(['own'])

    proxy.rows = [stored('other', TEN, 10, SERIES, 1)]
    await expect(keepRemindedRows([row], REMOVED, NOW)).resolves.toEqual({
      kept: [],
      inserts: [row],
    })
    const removed = await keepRemindedRows([row], REMOVED, NOW, new Set([1]))
    expect(removed.kept.map(({ id }) => id)).toEqual(['other'])
  })

  it.each([
    ['no lead', planned(TEN, { remindMinutesBefore: null })],
    ['a lead that opens long after the write', planned('2026-01-05T12:00:00.000Z')],
    ['no start', planned(TEN, { startAt: null })],
  ])('reads nothing for a row with %s', async (_what, row) => {
    await expect(keepRemindedRows([row], REMOVED, NOW)).resolves.toEqual({
      kept: [],
      inserts: [row],
    })
    expect(proxy.calls).toEqual([])
  })

  it('reads a reminder that opens while the write is under way', async () => {
    // Opens at 10:05, ten minutes on: a sync's batch may land that late.
    await keepRemindedRows([planned('2026-01-05T10:15:00.000Z')], REMOVED, NOW)

    expect(proxy.calls).toHaveLength(1)
  })
})

describe('rewrittenRow', () => {
  it('sets the planned values as a fresh insert would, re-armed only if the start moved', () => {
    const row = planned('2026-01-05T10:00:00.000Z')

    const values = rewrittenRow(row, NOW)

    expect(values).toEqual({
      ...row,
      allDay: false,
      seriesSlot: 0,
      reminderSentAt: rearmedReminderSentAt(events.startAt, row.startAt),
      movedFromAt: null,
      updatedAt: NOW,
    })
  })

  it('keeps the number of the time of the day the row is for', () => {
    const row = planned('2026-01-05T18:00:00.000Z', { seriesSlot: 2 })

    expect(rewrittenRow(row, NOW)).toHaveProperty('seriesSlot', 2)
  })
})
