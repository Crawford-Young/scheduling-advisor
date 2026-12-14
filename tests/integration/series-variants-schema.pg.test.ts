import { beforeAll, describe, expect, it, vi } from 'vitest'

// Migration 0055_series_day_variants (cybond-specs#46) on a real Postgres,
// applied from 0000 by the neon-http migrator like every migration here. It is
// additive: a series written without the new columns reads back with no
// variants and no merge target; the day-variants CHECK refuses anything but a
// JSON array; and each delete rule of the merge record holds.

vi.mock('server-only', () => ({}))

import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { eventSeries, seriesMergeEvents, seriesMerges, users } from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '0d000000-0000-4000-8000-000000000046'
const UNIQUE_VIOLATION = '23505'
const CHECK_VIOLATION = '23514'

/** The Postgres SQLSTATE a write failed with, wherever the driver put it. */
async function sqlStateOf(write: Promise<unknown>): Promise<string | undefined> {
  try {
    await write
  } catch (error) {
    let current: unknown = error
    while (current && typeof current === 'object') {
      const code = (current as { code?: unknown }).code
      if (typeof code === 'string') return code
      current = (current as { cause?: unknown }).cause
    }
    throw error
  }
  return undefined
}

/** A weekly series written as today's code writes one: no variant or merge column named. */
async function newSeries(userId: string = OWNER): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId,
      title: 'Gym',
      freq: 'weekly',
      weekdays: [1, 3],
      startMinutes: 420,
      durationMin: 60,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

async function newMerge(targetSeriesId: string, userId: string = OWNER): Promise<string> {
  const id = randomUUID()
  await db.insert(seriesMerges).values({
    id,
    userId,
    targetSeriesId,
    targetCreated: false,
    sources: [],
  })
  return id
}

async function seriesById(id: string): Promise<typeof eventSeries.$inferSelect | undefined> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  return row
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'pg-variants@example.test', name: 'Owner' })
})

describe('the migration', () => {
  it('reads a series written without the new columns as unmerged, with no variants', async () => {
    const row = await seriesById(await newSeries())
    expect(row?.dayVariants).toEqual([])
    expect(row?.mergedIntoId).toBeNull()
  })

  it('indexes the merge target on both sides and the owner timeline', async () => {
    const result = await db.execute<{ indexname: string }>(
      sql`SELECT indexname FROM pg_indexes
          WHERE indexname IN ('event_series_merged_into_id_idx',
            'series_merges_target_series_id_idx', 'series_merges_user_idx')
          ORDER BY indexname`,
    )
    expect(result.rows.map((row) => row.indexname)).toEqual([
      'event_series_merged_into_id_idx',
      'series_merges_target_series_id_idx',
      'series_merges_user_idx',
    ])
  })
})

describe('day_variants holds a JSON array only', () => {
  it('stores a variant list', async () => {
    const id = await newSeries()
    const variants = [{ weekday: 1 }, { weekday: 3, title: 'Legs', startMinutes: 480 }]
    await db.update(eventSeries).set({ dayVariants: variants }).where(eq(eventSeries.id, id))
    expect((await seriesById(id))?.dayVariants).toEqual(variants)
  })

  it.each([`'{"weekday":1}'`, `'1'`, `'null'`])('refuses %s', async (value) => {
    const id = await newSeries()
    expect(
      await sqlStateOf(
        db.execute(
          sql`UPDATE event_series SET day_variants = ${sql.raw(value)}::jsonb WHERE id = ${id}`,
        ),
      ),
    ).toBe(CHECK_VIOLATION)
  })
})

describe('merged_into_id', () => {
  it('points at another series and is cleared when that series is deleted', async () => {
    const target = await newSeries()
    const source = await newSeries()
    await db.update(eventSeries).set({ mergedIntoId: target }).where(eq(eventSeries.id, source))
    expect((await seriesById(source))?.mergedIntoId).toBe(target)

    await db.delete(eventSeries).where(eq(eventSeries.id, target))

    const kept = await seriesById(source)
    expect(kept).toBeDefined()
    expect(kept?.mergedIntoId).toBeNull()
  })
})

describe('the merge record', () => {
  it('keeps one row per merge and event, and refuses an unknown kind', async () => {
    const mergeId = await newMerge(await newSeries())
    const eventId = randomUUID()
    await db
      .insert(seriesMergeEvents)
      .values({ mergeId, eventId, fromSeriesId: null, kind: 'inserted' })

    expect(
      await sqlStateOf(
        db.insert(seriesMergeEvents).values({ mergeId, eventId, kind: 'reparented' }),
      ),
    ).toBe(UNIQUE_VIOLATION)
    expect(
      await sqlStateOf(
        db.execute(
          sql`INSERT INTO series_merge_events (merge_id, event_id, kind)
              VALUES (${mergeId}, ${randomUUID()}, 'moved')`,
        ),
      ),
    ).toBe(CHECK_VIOLATION)
  })

  it('goes with its target series, taking its event rows', async () => {
    const target = await newSeries()
    const mergeId = await newMerge(target)
    await db
      .insert(seriesMergeEvents)
      .values({ mergeId, eventId: randomUUID(), fromSeriesId: randomUUID(), kind: 'reparented' })

    await db.delete(eventSeries).where(eq(eventSeries.id, target))

    expect(await db.select().from(seriesMerges).where(eq(seriesMerges.id, mergeId))).toEqual([])
    expect(
      await db.select().from(seriesMergeEvents).where(eq(seriesMergeEvents.mergeId, mergeId)),
    ).toEqual([])
  })

  it('goes with its owner', async () => {
    const other = randomUUID()
    await db.insert(users).values({ id: other, email: 'pg-variants-2@example.test', name: 'Two' })
    const mergeId = await newMerge(await newSeries(other), other)

    await db.delete(users).where(eq(users.id, other))

    expect(await db.select().from(seriesMerges).where(eq(seriesMerges.id, mergeId))).toEqual([])
  })
})
