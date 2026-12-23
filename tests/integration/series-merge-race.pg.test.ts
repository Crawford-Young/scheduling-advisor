import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A merge and its Undo against a write that lands between their reads and
// their one batch (cybond-specs#57, docs/agents/series-and-habits.md). The
// other write is the app's own, committed just before the batch leaves
// (`justBefore`), and every row of the person's is read back: the batch's
// guard refuses with words that say to try again, and nothing of the batch is
// left. Only `next/cache` and `server-only` are mocked. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, inArray, isNull, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, seriesMergeEvents, seriesMerges, users } from '@/db/schema'
import { updateEventFor } from '@/server/core/events'
import { NOT_FOUND } from '@/lib/refusals'
import {
  createSeriesFor,
  deleteSeriesFor,
  SERIES_MERGED,
  updateSeriesFor,
} from '@/server/core/series'
import { SERIES_EDIT_FAILED, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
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
/** The "All in series" batch: its first statement writes the series row. */
const SERIES_EDIT = 'update "event_series" set "visibility"'
/** A series save's batch: its first statement writes the series row. */
const SERIES_SAVE = 'update "event_series"'
/** The "All in series" read of the series, after its read of the edited event. */
const SERIES_READ = 'select "freq"'
/** An "All in series" save that changes nothing of the series: its occurrences alone. */
const OCCURRENCES_SAVE = 'update "events"'
/** How long the in-flight generation write holds its rows uncommitted. */
const IN_FLIGHT_SECONDS = 1
const POLL_MS = 20
const POLL_ATTEMPTS = 100
/** Past every generated occurrence: a day only the in-flight write fills. */
const DAYS_AHEAD = 365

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

/**
 * Answers once another connection's activity matches `condition` (a column
 * test on `pg_stat_activity`); throws `never` when none does in time, so a
 * race that was not played fails instead of passing.
 */
async function untilActivity(condition: SQL, never: string): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where pid <> pg_backend_pid() and ${condition}`,
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  throw new Error(never)
}

/** The person's events no series holds: a row a deleted series left behind. */
async function orphans(): Promise<unknown[]> {
  return db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.userId, OWNER), isNull(events.seriesId)))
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

describe('a series save against a merge before its batch (cybond-specs#57)', () => {
  // The merge ends the series the save read: its row takes no save any more,
  // and neither do the sessions the save would have carried the change to.
  it.each([
    ['a stricter level', { visibility: 'private' }],
    ['a location switched off', { locationVisible: false }],
    ['fixed', { fixed: true }],
    ['the reminder', { remindMinutesBefore: 60 }],
    ['tracked', { tracked: true }],
    ['tracked with a stricter level', { tracked: true, visibility: 'private' }],
  ])('saving %s writes nothing, and says so when sent again', async (_change, fields) => {
    const { push, pull } = await seedSources()
    await db
      .update(eventSeries)
      .set({ visibility: 'public', locationVisible: true, tracked: false })
      .where(eq(eventSeries.userId, OWNER))
    // A done session stays on the series it was made by.
    await db
      .update(events)
      .set({ status: 'completed' })
      .where(
        inArray(
          events.id,
          db
            .select({ id: events.id })
            .from(events)
            .where(eq(events.seriesId, push))
            .orderBy(asc(events.startAt))
            .limit(1),
        ),
      )
    await db.insert(events).values({
      userId: OWNER,
      seriesId: push,
      title: 'Push',
      startAt: new Date(Date.now() - DAYS_PER_WEEK * MS_PER_DAY),
      endAt: new Date(Date.now() - DAYS_PER_WEEK * MS_PER_DAY + DURATION_MIN * 60_000),
      visibility: 'public',
      locationVisible: true,
    })
    let before: unknown
    const ran = justBefore(SERIES_SAVE, async () => {
      await merged([push, pull])
      before = await snapshot()
    })

    const result = await updateSeriesFor(OWNER, { id: push, ...fields })

    expect(ran()).toBe(true)
    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    expect(await snapshot()).toEqual(before)
    expect(await updateSeriesFor(OWNER, { id: push, ...fields })).toEqual({ error: SERIES_MERGED })
  })
})

describe('an "All in series" edit against an Undo before its batch (cybond-specs#57)', () => {
  it.each([
    ['the app', {}],
    ['MCP, refusing fixed events', { unlessFixed: true }],
  ])('through %s, answers Not found and writes nothing', async (_through, options) => {
    const { push, pull } = await seedSources()
    const { id, mergeId } = await merged([push, pull])
    const [edited] = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.seriesId, id))
      .orderBy(asc(events.startAt))
      .limit(1)
    let undone: unknown
    let before: unknown
    justBefore(SERIES_EDIT, async () => {
      undone = await undoSeriesMergeFor(OWNER, { mergeId })
      before = await snapshot()
    })

    const result = await updateSeriesOccurrencesFor(
      OWNER,
      { eventId: edited!.id, fields: { visibility: 'private' } },
      options,
    )

    expect(undone).toHaveProperty('data')
    expect(result).toEqual({ error: NOT_FOUND })
    expect(await snapshot()).toEqual(before)
  })
})

// The calendar says which series its page showed the event in. Undo puts the
// event back on one source: a save meant for both must not reach that one alone.
describe('an "All in series" edit from a page that shows the merged series (cybond-specs#57)', () => {
  interface Opened {
    readonly push: string
    readonly pull: string
    readonly gym: string
    readonly undo: () => Promise<unknown>
    readonly event: { readonly id: string; readonly startAt: Date; readonly endAt: Date }
  }

  async function opened(): Promise<Opened> {
    const { push, pull } = await seedSources()
    const { id: gym, mergeId } = await merged([push, pull])
    const [first] = await db
      .select({ id: events.id, startAt: events.startAt, endAt: events.endAt })
      .from(events)
      .where(eq(events.seriesId, gym))
      .orderBy(asc(events.startAt))
      .limit(1)
    return {
      push,
      pull,
      gym,
      undo: () => undoSeriesMergeFor(OWNER, { mergeId }),
      event: { id: first!.id, startAt: first!.startAt!, endAt: first!.endAt! },
    }
  }

  const later = (at: Date): string => new Date(at.getTime() + 60 * 60_000).toISOString()

  it.each([
    ['a stricter level', () => ({ fields: { visibility: 'private' } })],
    ['a title', () => ({ fields: { title: 'Training' } })],
    [
      'a move',
      (event: Opened['event']) => ({ startAt: later(event.startAt), endAt: later(event.endAt) }),
    ],
  ])('%s after the Undo asks to save again and writes nothing', async (_what, change) => {
    const { gym, undo, event } = await opened()
    expect(await undo()).toHaveProperty('data')
    const before = await snapshot()

    const result = await updateSeriesOccurrencesFor(
      OWNER,
      { eventId: event.id, ...change(event) },
      { shownSeriesId: gym },
    )

    expect(result).toEqual({ error: SERIES_EDIT_FAILED })
    expect(await snapshot()).toEqual(before)
  })

  it.each([
    ['its read of the series', SERIES_READ, () => ({ fields: { visibility: 'private' } })],
    ['its batch', SERIES_EDIT, () => ({ fields: { visibility: 'private' } })],
    [
      'its one write, the time sent as it stands',
      OCCURRENCES_SAVE,
      (event: Opened['event']) => ({
        startAt: event.startAt.toISOString(),
        endAt: event.endAt.toISOString(),
      }),
    ],
  ])('an Undo just before %s asks to save again', async (_when, statement, change) => {
    const { gym, undo, event } = await opened()
    let undone: unknown
    let before: unknown
    const ran = justBefore(statement, async () => {
      undone = await undo()
      before = await snapshot()
    })

    const result = await updateSeriesOccurrencesFor(
      OWNER,
      { eventId: event.id, ...change(event) },
      { shownSeriesId: gym },
    )

    expect(ran()).toBe(true)
    expect(undone).toHaveProperty('data')
    expect(result).toEqual({ error: SERIES_EDIT_FAILED })
    expect(await snapshot()).toEqual(before)
  })

  it('saved again from the page as it is now, it reaches the series the event is back in', async () => {
    const { push, pull, undo, event } = await opened()
    expect(await undo()).toHaveProperty('data')
    const [back] = await db
      .select({ seriesId: events.seriesId })
      .from(events)
      .where(eq(events.id, event.id))
    expect([push, pull]).toContain(back!.seriesId)

    const result = await updateSeriesOccurrencesFor(
      OWNER,
      { eventId: event.id, fields: { title: 'Training' } },
      { shownSeriesId: back!.seriesId! },
    )

    expect(result).toEqual({ data: { count: expect.any(Number) } })
    const titles = await db
      .select({ id: eventSeries.id, title: eventSeries.title })
      .from(eventSeries)
      .where(eq(eventSeries.userId, OWNER))
    expect(titles.filter(({ title }) => title === 'Training').map(({ id }) => id)).toEqual([
      back!.seriesId,
    ])
  })

  it('an occurrence the Undo deleted is Not found, before the save and during it', async () => {
    for (const statement of [null, SERIES_EDIT]) {
      const { gym, undo } = await opened()
      const [made] = await db
        .select({ id: seriesMergeEvents.eventId })
        .from(seriesMergeEvents)
        .innerJoin(seriesMerges, eq(seriesMerges.id, seriesMergeEvents.mergeId))
        .where(and(eq(seriesMerges.targetSeriesId, gym), eq(seriesMergeEvents.kind, 'inserted')))
        .limit(1)
      if (statement === null) await undo()
      else justBefore(statement, undo)

      expect(
        await updateSeriesOccurrencesFor(
          OWNER,
          { eventId: made!.id, fields: { visibility: 'private' } },
          { shownSeriesId: gym },
        ),
      ).toEqual({ error: NOT_FOUND })
      expect(await db.select().from(eventSeries).where(eq(eventSeries.id, gym))).toEqual([])
    }
  })

  it.each([
    ['with its upcoming events', 'deleteFuture'],
    ['and its events kept on their own', 'keep'],
  ])('a series deleted %s just before its batch is Not found', async (_how, mode) => {
    const { gym, event } = await opened()
    const ran = justBefore(SERIES_EDIT, () => deleteSeriesFor(OWNER, { id: gym, mode }))

    const result = await updateSeriesOccurrencesFor(
      OWNER,
      { eventId: event.id, fields: { visibility: 'private' } },
      { shownSeriesId: gym },
    )

    expect(ran()).toBe(true)
    expect(result).toEqual({ error: NOT_FOUND })
  })

  // A merge is no Undo: the series the page showed still stands, merged away.
  it('a merge since the page loaded saves to the merged series, as before', async () => {
    const { push, pull } = await seedSources()
    const [event] = await db
      .select({ id: events.id })
      .from(events)
      .where(eq(events.seriesId, push))
      .orderBy(asc(events.startAt))
      .limit(1)
    const { id: gym } = await merged([push, pull])

    const result = await updateSeriesOccurrencesFor(
      OWNER,
      { eventId: event!.id, fields: { visibility: 'private' } },
      { shownSeriesId: push },
    )

    expect(result).toEqual({ data: { count: expect.any(Number) } })
    const [saved] = await db.select().from(eventSeries).where(eq(eventSeries.id, gym))
    expect(saved!.visibility).toBe('private')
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

  // A generation claim in flight when Undo starts: what its one statement does
  // (stamp the series row, INSERT an occurrence) is held open in a batch that
  // sleeps before it commits, on its own connection. Undo must wait for it on
  // the merged series' row, then refuse on the new stamp: a batch that does
  // not take that row first passes the guard on the old stamp, waits only at
  // the series' DELETE, and unlinks the occurrence (ON DELETE SET NULL), a
  // twin of the day a restored source generates again.
  it('waits on a generation claim in flight, refuses, and leaves no orphaned row', async () => {
    const { push, pull } = await seedSources()
    const { id, mergeId } = await merged([push, pull])
    const nextYear = new Date(Date.now() + DAYS_AHEAD * MS_PER_DAY)
    const inFlight = db.batch([
      db.update(eventSeries).set({ updatedAt: new Date() }).where(eq(eventSeries.id, id)),
      db.insert(events).values({
        userId: OWNER,
        seriesId: id,
        title: 'Gym',
        startAt: nextYear,
        endAt: new Date(nextYear.getTime() + DURATION_MIN * 60_000),
      }),
      db.execute(sql`select pg_sleep(${IN_FLIGHT_SECONDS})`),
    ])
    await untilActivity(
      sql`query like 'select pg_sleep(%'`,
      'the in-flight batch never reached its sleep',
    )

    const undoing = undoSeriesMergeFor(OWNER, { mergeId })
    // Undo waits on the series row the in-flight write holds: the race was
    // played. An Undo that started after the write committed never waits, and
    // the case fails here instead of passing.
    await untilActivity(sql`wait_event_type = 'Lock'`, 'Undo never waited on the in-flight write')
    const result = await undoing
    await inFlight

    expect(result).toEqual({ error: SERIES_MERGE_UNDO_MOVED })
    expect(await orphans()).toEqual([])
    // Trying again reads the new row and undoes, taking the untouched occurrence with it.
    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toEqual({
      data: { seriesIds: [push, pull] },
    })
    expect(await orphans()).toEqual([])
    expect(await db.select().from(eventSeries).where(eq(eventSeries.id, id))).toEqual([])
  })
})
