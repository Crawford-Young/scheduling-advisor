import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A merge and its Undo against a write that lands between their reads and
// their one batch (cybond-specs#57, docs/agents/series-and-habits.md). The
// other write is the app's own, committed just before the batch leaves
// (`justBefore`), and every row of the person's is read back: the batch's
// guard refuses with words that say to try again, and nothing of the batch is
// left. Only `next/cache` and `server-only` are mocked. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, inArray } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, seriesMergeEvents, seriesMerges, users } from '@/db/schema'
import { updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import {
  mergeSeriesFor,
  SERIES_MERGE_STALE,
  SERIES_MERGE_UNDO_MOVED,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '57100000-0000-4000-8000-000000000057'
const ZONE = 'Europe/Berlin'
const MONDAY = 1
const TUESDAY = 2
const MINUTES_PER_HOUR = 60
const START_HOUR = 9
const DURATION_MIN = 30
const MS_PER_DAY = 24 * MINUTES_PER_HOUR * 60_000
const DAYS_PER_WEEK = 7
const WEEKS_GENERATED_BEHIND = 3
/** The merge's batch: its guard ends the sources. */
const MERGE_GUARD = 'with "ended"'
/** Undo's batch: its guard claims the merge record. */
const UNDO_GUARD = 'with "claimed"'

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-571@example.test', name: 'Owner', username: 'pg_571' })
})

beforeEach(async () => {
  await db.delete(seriesMerges).where(eq(seriesMerges.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.update(eventSeries).set({ mergedIntoId: null }).where(eq(eventSeries.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

afterEach(() => {
  restoreFetch()
})

/** A weekly Berlin series through the app's own create. */
async function seedSeries(title: string, weekday: number): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'weekly',
    weekdays: [weekday],
    startMinutes: START_HOUR * MINUTES_PER_HOUR,
    durationMin: DURATION_MIN,
    timeZone: ZONE,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

/** Push on Mondays and Pull on Tuesdays, Pull generated three weeks behind Push. */
async function seedSources(): Promise<{ push: string; pull: string }> {
  const push = await seedSeries('Push', MONDAY)
  const pull = await seedSeries('Pull', TUESDAY)
  const cut = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
  const behind = await db
    .select({ id: events.id, startAt: events.startAt })
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, pull)))
  await db.delete(events).where(
    inArray(
      events.id,
      behind.filter((row) => row.startAt! > cut).map((row) => row.id),
    ),
  )
  await db.update(eventSeries).set({ generatedThrough: cut }).where(eq(eventSeries.id, pull))
  return { push, pull }
}

/** Every row of the person's that a merge or its Undo writes. */
async function snapshot(): Promise<unknown> {
  const merges = await db
    .select()
    .from(seriesMerges)
    .where(eq(seriesMerges.userId, OWNER))
    .orderBy(asc(seriesMerges.id))
  const mergeIds = merges.map((merge) => merge.id)
  return {
    series: await db
      .select()
      .from(eventSeries)
      .where(eq(eventSeries.userId, OWNER))
      .orderBy(asc(eventSeries.id)),
    events: await db.select().from(events).where(eq(events.userId, OWNER)).orderBy(asc(events.id)),
    merges,
    records:
      mergeIds.length === 0
        ? []
        : await db
            .select()
            .from(seriesMergeEvents)
            .where(inArray(seriesMergeEvents.mergeId, mergeIds))
            .orderBy(asc(seriesMergeEvents.mergeId), asc(seriesMergeEvents.eventId)),
  }
}

async function merged(seriesIds: string[]): Promise<{ id: string; mergeId: string }> {
  const result = await mergeSeriesFor(OWNER, { seriesIds, title: 'Gym' })
  if (!('data' in result)) throw new Error(`the merge was refused: ${JSON.stringify(result)}`)
  return { id: result.data.seriesId, mergeId: result.data.mergeId }
}

describe('mergeSeriesFor against a write before its batch (cybond-specs#57)', () => {
  it('refuses when a source is edited after the read, and writes nothing', async () => {
    const { push, pull } = await seedSources()
    let before: unknown
    const ran = justBefore(MERGE_GUARD, async () => {
      await updateSeriesFor(OWNER, { id: pull, title: 'Pull day' })
      before = await snapshot()
    })

    expect(await mergeSeriesFor(OWNER, { seriesIds: [push, pull], title: 'Gym' })).toEqual({
      error: SERIES_MERGE_STALE,
    })
    expect(ran()).toBe(true)
    expect(await snapshot()).toEqual(before)
  })
})

describe('undoSeriesMergeFor against a write before its batch (cybond-specs#57)', () => {
  it('refuses when the merged series is stamped after the read, and a retry undoes it', async () => {
    const { push, pull } = await seedSources()
    const { id, mergeId } = await merged([push, pull])
    let before: unknown
    const ran = justBefore(UNDO_GUARD, async () => {
      await updateSeriesFor(OWNER, { id, title: 'Training' })
      before = await snapshot()
    })

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toEqual({
      error: SERIES_MERGE_UNDO_MOVED,
    })
    expect(ran()).toBe(true)
    expect(await snapshot()).toEqual(before)

    // A rename leaves Undo open, so trying again, as the words say, undoes it.
    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toEqual({
      data: { seriesIds: [push, pull] },
    })
  })

  it('refuses when an occurrence it would delete is completed after the read, and keeps it', async () => {
    const { push, pull } = await seedSources()
    const { id, mergeId } = await merged([push, pull])
    // A catch-up occurrence the merged series made for Pull: Undo deletes it
    // while it is untouched, since Pull generates it again.
    const [caughtUp] = await db
      .select({ id: seriesMergeEvents.eventId })
      .from(seriesMergeEvents)
      .where(and(eq(seriesMergeEvents.mergeId, mergeId), eq(seriesMergeEvents.kind, 'inserted')))
    let before: unknown
    const ran = justBefore(UNDO_GUARD, async () => {
      await updateEventFor(OWNER, { id: caughtUp!.id, status: 'completed' })
      before = await snapshot()
    })

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toEqual({
      error: SERIES_MERGE_UNDO_MOVED,
    })
    expect(ran()).toBe(true)
    expect(await snapshot()).toEqual(before)

    // Trying again reads it done and gives it back to Pull, the series it was made for.
    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')
    const [kept] = await db
      .select({ seriesId: events.seriesId, status: events.status })
      .from(events)
      .where(eq(events.id, caughtUp!.id))
    expect(kept).toEqual({ seriesId: pull, status: 'completed' })
    expect(await db.select().from(eventSeries).where(eq(eventSeries.id, id))).toEqual([])
  })
})
