import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// One `allowFixed` confirm on an "All in series" edit moves only the row the
// person edited (#208, owner ruling): the series' other fixed occurrences keep
// their start, end, all-day flag and reminder exactly as stored, while the
// unfixed ones move as before. The hold is a CASE inside the occurrences'
// UPDATE, so this file runs it on a real Postgres and reads every row back.
// The MCP tools' option (`unlessFixed`) still refuses any series with a fixed
// row, whatever a caller adds. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import { createSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '20800000-0000-4000-8000-000000000208'
/** The app's clock: a plain UTC morning, before every occurrence below. */
const NOW = '2026-02-02T06:00:00.000Z'
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 3_600_000
/** Daily at 09:00 UTC for an hour. */
const START_MINUTES = 540
const DURATION_MIN = 60
/** When the stored reminders were sent: kept on a held row, cleared on a moved one. */
const SENT_AT = new Date('2026-02-01T08:00:00.000Z')
const LEAD_MIN = 10

interface Row {
  readonly id: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly fixed: boolean
  readonly reminderSentAt: Date | null
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-fixed@example.test', name: 'Owner', username: 'pg_fixed' })
})

afterEach(async () => {
  vi.useRealTimers()
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

async function rowsOf(seriesId: string): Promise<Row[]> {
  return db
    .select({
      id: events.id,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
      reminderSentAt: events.reminderSentAt,
    })
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
    .orderBy(asc(events.startAt))
}

/**
 * A daily series created at the frozen `NOW`, every row's reminder marked
 * sent, and its first and third occurrences fixed: the first is the one edited.
 */
async function seriesWithFixedRows(): Promise<{ seriesId: string; before: Row[] }> {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(NOW) })
  const created = await createSeriesFor(OWNER, {
    title: 'Standup',
    freq: 'daily',
    startMinutes: START_MINUTES,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const seriesId = created.data.id
  await db
    .update(events)
    .set({ reminderSentAt: SENT_AT })
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
  const listed = await rowsOf(seriesId)
  for (const fixedRow of [listed[0]!, listed[2]!]) {
    await db.update(events).set({ fixed: true }).where(eq(events.id, fixedRow.id))
  }
  return { seriesId, before: await rowsOf(seriesId) }
}

function later(instant: Date | null, ms: number): Date {
  return new Date(instant!.getTime() + ms)
}

/** "All in series" on the first (fixed) occurrence, as the calendar sends it once confirmed. */
async function editFirst(
  before: readonly Row[],
  startMs: number,
  endMs: number,
  extra: Readonly<Record<string, unknown>> = {},
): Promise<unknown> {
  const first = before[0]!
  return updateSeriesOccurrencesFor(OWNER, {
    eventId: first.id,
    startAt: later(first.startAt, startMs).toISOString(),
    endAt: later(first.endAt, endMs).toISOString(),
    allowFixed: true,
    ...extra,
  })
}

describe('"All in series" with allowFixed (#208)', () => {
  it('moves the edited row and the unfixed rows; the other fixed row stays as stored', async () => {
    const { seriesId, before } = await seriesWithFixedRows()
    expect(before.length).toBeGreaterThan(3)

    expect(await editFirst(before, MS_PER_HOUR, MS_PER_HOUR)).toEqual({
      data: { count: before.length },
    })

    const after = await rowsOf(seriesId)
    const byId = new Map(after.map((row) => [row.id, row]))
    for (const [index, row] of before.entries()) {
      const now = byId.get(row.id)!
      if (index === 2) {
        expect(now, 'the other fixed row').toEqual(row)
      } else {
        expect(now.startAt, `row ${index}`).toEqual(later(row.startAt, MS_PER_HOUR))
        expect(now.endAt, `row ${index}`).toEqual(later(row.endAt, MS_PER_HOUR))
        expect(now.reminderSentAt, `row ${index}`).toBeNull()
      }
    }
    // The rule moved too, so occurrences generated later are at the new time.
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
    expect(series!.startMinutes).toBe(START_MINUTES + 60)
  })

  it('a resize: the other fixed row keeps its end, the unfixed rows take the new length', async () => {
    const { seriesId, before } = await seriesWithFixedRows()
    const longer = 30 * MS_PER_MINUTE

    expect(await editFirst(before, 0, longer)).toHaveProperty('data')

    const after = new Map((await rowsOf(seriesId)).map((row) => [row.id, row]))
    expect(after.get(before[2]!.id)).toEqual(before[2])
    expect(after.get(before[0]!.id)!.endAt).toEqual(later(before[0]!.endAt, longer))
    expect(after.get(before[1]!.id)!.endAt).toEqual(later(before[1]!.endAt, longer))
    expect(after.get(before[1]!.id)!.startAt).toEqual(before[1]!.startAt)
  })

  it('an all-day change and a new lead time: the other fixed row keeps its flag, its reminder re-armed', async () => {
    const { seriesId, before } = await seriesWithFixedRows()

    const result = await editFirst(before, MS_PER_HOUR, MS_PER_HOUR, {
      allDay: true,
      fields: { remindMinutesBefore: LEAD_MIN },
    })
    expect(result).toHaveProperty('data')

    const after = new Map((await rowsOf(seriesId)).map((row) => [row.id, row]))
    const held = after.get(before[2]!.id)!
    expect(held).toEqual({ ...before[2], reminderSentAt: null })
    expect(after.get(before[1]!.id)).toMatchObject({
      allDay: true,
      startAt: later(before[1]!.startAt, MS_PER_HOUR),
    })
  })

  it('un-fixing them in the same call moves every row', async () => {
    const { seriesId, before } = await seriesWithFixedRows()

    const result = await editFirst(before, MS_PER_HOUR, MS_PER_HOUR, { fields: { fixed: false } })
    expect(result).toHaveProperty('data')

    for (const row of await rowsOf(seriesId)) {
      const was = before.find((b) => b.id === row.id)!
      expect(row.startAt).toEqual(later(was.startAt, MS_PER_HOUR))
      expect(row.fixed).toBe(false)
    }
  })

  it('the MCP option still refuses the whole series: allowFixed lifts nothing there', async () => {
    const { seriesId, before } = await seriesWithFixedRows()

    const result = await updateSeriesOccurrencesFor(
      OWNER,
      {
        eventId: before[1]!.id,
        startAt: later(before[1]!.startAt, MS_PER_HOUR).toISOString(),
        endAt: later(before[1]!.endAt, MS_PER_HOUR).toISOString(),
        allowFixed: true,
      },
      { unlessFixed: true },
    )

    expect(result).toEqual({ error: FIXED_EVENT_ERROR })
    expect(await rowsOf(seriesId)).toEqual(before)
  })
})
