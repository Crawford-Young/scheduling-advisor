import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// An "All in series" move starts every row where generation would (#555), on a
// real Postgres. A new start that falls in a fall-back's repeated hour or a
// spring-forward's skipped hour is resolved by generation's rule
// (`wallClockToUtc`): a repeated wall clock at its FIRST occurrence, a skipped
// one at the gap's end. Postgres's own `AT TIME ZONE` takes the second
// occurrence and pushes a skipped time an hour later, so before #555 a moved
// row and the slot generation builds from the moved rule stood at different
// instants. The series' first start (`startsAt`) and its mark
// (`generatedThrough`) move by the same rule. Each case creates a daily series
// anchored on a New York DST night, plants its mark there, moves the next
// day's occurrence an hour later "All in series", then compares every row with
// the slot generation builds from the moved rule. Only `next/cache` and
// `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { generateSeriesSeeds, resolveGenerationWindow } from '@/lib/series-generation'
import { createSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '55500000-0000-4000-8000-000000000555'
const MS_PER_MINUTE = 60_000
const NEW_YORK = 'America/New_York'
const MOVE_MIN = 60

interface Occurrence {
  readonly id: string
  readonly startAt: Date
  readonly endAt: Date
}

interface DstCase {
  /** The app's clock when the series is created and moved: a plain day before the night. */
  readonly now: string
  /** The rule as created: its start in minutes after local midnight, and its length. */
  readonly startMinutes: number
  readonly durationMin: number
  /** The night's slot of the rule as created: the anchor, and the planted mark. */
  readonly anchor: string
  /** Where generation puts the night's slot after the move, and its end. */
  readonly nightStart: string
  readonly nightEnd: string
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({
    id: OWNER,
    email: 'pg-dst-start@example.test',
    name: 'Owner',
    username: 'pg_dst_start',
  })
})

afterEach(async () => {
  vi.useRealTimers()
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

async function pendingOf(seriesId: string): Promise<Occurrence[]> {
  const rows = await db
    .select({ id: events.id, startAt: events.startAt, endAt: events.endAt })
    .from(events)
    .where(
      and(
        eq(events.userId, OWNER),
        eq(events.seriesId, seriesId),
        eq(events.status, 'pending'),
        gt(events.startAt, new Date()),
      ),
    )
    .orderBy(asc(events.startAt))
  return rows.map((row) => ({ id: row.id, startAt: row.startAt!, endAt: row.endAt! }))
}

/**
 * A daily New York series anchored on the night, created at the frozen `now`,
 * with its first weeks generated and its mark planted on the night's slot (a
 * mark stands wherever a window or an `until` ended).
 */
async function createAnchored(dst: DstCase, title: string): Promise<string> {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(dst.now) })
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: dst.startMinutes,
    durationMin: dst.durationMin,
    timeZone: NEW_YORK,
    anchorStartAt: dst.anchor,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  await db
    .update(eventSeries)
    .set({ generatedThrough: new Date(dst.anchor) })
    .where(eq(eventSeries.id, created.data.id))
  return created.data.id
}

/** "All in series" on the day after the night (a plain day: wall clock = real time). */
async function moveDayAfter(seriesId: string): Promise<void> {
  const [, dayAfter] = await pendingOf(seriesId)
  const shift = MOVE_MIN * MS_PER_MINUTE
  const moved = await updateSeriesOccurrencesFor(OWNER, {
    eventId: dayAfter!.id,
    startAt: new Date(dayAfter!.startAt.getTime() + shift).toISOString(),
    endAt: new Date(dayAfter!.endAt.getTime() + shift).toISOString(),
  })
  expect(moved).toHaveProperty('data')
}

/** Each slot's end as generation builds it from the series' stored (moved) rule, by start. */
async function generatedSlots(seriesId: string): Promise<Map<string, string>> {
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  const seeds = generateSeriesSeeds({
    series: { ...series!, generatedThrough: null },
    window: resolveGenerationWindow(new Date()),
  })
  return new Map(seeds.map((seed) => [seed.startAt.toISOString(), seed.endAt.toISOString()]))
}

describe('an "All in series" start in a DST change lands where generation puts it (#555)', () => {
  it.each<[string, DstCase]>([
    [
      // 01:30 EST + 1 h is the skipped 02:30: the gap's end, 03:00 EDT (Postgres: 03:30).
      // Its wall-clock end, 03:00, is not after it: the 30 minutes are real time.
      'a move into the spring-forward gap, New York 2026-03-08',
      {
        now: '2026-03-05T17:00:00Z',
        startMinutes: 90,
        durationMin: 30,
        anchor: '2026-03-08T06:30:00Z',
        nightStart: '2026-03-08T07:00:00Z',
        nightEnd: '2026-03-08T07:30:00Z',
      },
    ],
    [
      // 00:30 EDT + 1 h is the repeated 01:30: its first, 01:30 EDT (Postgres: 01:30 EST).
      'a move into the fall-back repeated hour, New York 2026-11-01',
      {
        now: '2026-10-29T16:00:00Z',
        startMinutes: 30,
        durationMin: 30,
        anchor: '2026-11-01T04:30:00Z',
        nightStart: '2026-11-01T05:30:00Z',
        nightEnd: '2026-11-01T07:00:00Z',
      },
    ],
  ])('%s', async (title, dst) => {
    const id = await createAnchored(dst, title)

    await moveDayAfter(id)

    // Soft: the night's row and the series' marks each report, whichever is off.
    const rows = await pendingOf(id)
    expect
      .soft({ start: rows[0]?.startAt.toISOString(), end: rows[0]?.endAt.toISOString() })
      .toEqual({
        start: new Date(dst.nightStart).toISOString(),
        end: new Date(dst.nightEnd).toISOString(),
      })
    const [series] = await db
      .select({ startsAt: eventSeries.startsAt, generatedThrough: eventSeries.generatedThrough })
      .from(eventSeries)
      .where(eq(eventSeries.id, id))
    expect
      .soft({
        startsAt: series?.startsAt?.toISOString(),
        generatedThrough: series?.generatedThrough?.toISOString(),
      })
      .toEqual({
        startsAt: new Date(dst.nightStart).toISOString(),
        generatedThrough: new Date(dst.nightStart).toISOString(),
      })
    const generated = await generatedSlots(id)
    for (const row of rows) {
      const start = row.startAt.toISOString()
      expect({ start, end: row.endAt.toISOString() }).toEqual({ start, end: generated.get(start) })
    }
  })
})
