import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// What a sharing save on a merged series writes onto the sessions that stay on
// the series merged into it, against a real Postgres (cybond-specs#57,
// docs/agents/series-and-habits.md). Only `next/cache`, `server-only` and the
// limiter are mocked. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, seriesMerges, users } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { mergeSeriesFor, undoSeriesMergeFor } from '@/server/core/series-merge'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '57000000-0000-4000-8000-000000000157'
const ZONE = 'Europe/Berlin'
const MONDAY = 1
const TUESDAY = 2
const WEDNESDAY = 3
const THURSDAY = 4
const START_MINUTES = 540
const LATER_MINUTES = 1080
const DURATION_MIN = 30
const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 86_400_000
const DAYS_PER_WEEK = 7
const NOON_HOUR = 12

type EventRow = typeof events.$inferSelect

const OPEN = { visibility: 'public', locationVisible: true, descriptionVisible: true } as const

function note(id: string, shared: boolean): DetailBlock {
  return { id, kind: 'note', text: `Text ${id}`, shared }
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-157@example.test', name: 'Owner', username: 'pg_157' })
})

beforeEach(async () => {
  await db.delete(seriesMerges).where(eq(seriesMerges.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.update(eventSeries).set({ mergedIntoId: null }).where(eq(eventSeries.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

/** An open weekly series on `weekday`, through the app's own create. */
async function seedSeries(
  title: string,
  weekday: number,
  details: readonly DetailBlock[] = [],
): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    ...OPEN,
    location: 'North hall',
    description: 'Bring a towel',
    details,
    freq: 'weekly',
    weekdays: [weekday],
    startMinutes: START_MINUTES,
    durationMin: DURATION_MIN,
    timeZone: ZONE,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

/** Noon UTC on a `weekday` at least a week ago: the same day in Berlin. */
function pastDay(weekday: number): Date {
  const day = new Date(Date.now() - DAYS_PER_WEEK * MS_PER_DAY)
  day.setUTCHours(NOON_HOUR, 0, 0, 0)
  const back = (day.getUTCDay() - weekday + DAYS_PER_WEEK) % DAYS_PER_WEEK
  return new Date(day.getTime() - back * MS_PER_DAY)
}

/** An open past session of the series, on `weekday`. */
async function seedPast(
  seriesId: string,
  weekday: number,
  values: Partial<typeof events.$inferInsert> = {},
): Promise<string> {
  const startAt = pastDay(weekday)
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      seriesId,
      title: 'Earlier session',
      startAt,
      endAt: new Date(startAt.getTime() + DURATION_MIN * MS_PER_MINUTE),
      ...OPEN,
      ...values,
    })
    .returning({ id: events.id })
  return row!.id
}

async function merged(seriesIds: string[]): Promise<{ seriesId: string; mergeId: string }> {
  const result = await mergeSeriesFor(OWNER, { seriesIds, title: 'Gym' })
  if (!('data' in result)) throw new Error(`the merge was refused: ${JSON.stringify(result)}`)
  return result.data
}

async function session(id: string): Promise<EventRow> {
  const [row] = await db.select().from(events).where(eq(events.id, id))
  return row!
}

/** The ids of the blocks a session still shares. */
async function sharedBlocks(id: string): Promise<string[]> {
  return ((await session(id)).details as DetailBlock[])
    .filter((block) => block.shared)
    .map((block) => block.id)
}

type SharingFields = Partial<{
  visibility: 'public' | 'friends' | 'busy' | 'private'
  locationVisible: boolean
  descriptionVisible: boolean
  details: DetailBlock[]
}>

/** Every way a person sets a whole series' sharing, its upcoming sessions' too. */
const SHARE_TOO = { upcomingSharing: 'share' }
const PATHS = {
  'the series form': (id: string, fields: SharingFields) =>
    updateSeriesFor(OWNER, { id, ...fields, ...SHARE_TOO }),
  'the series form, with a new time': (id: string, fields: SharingFields) =>
    updateSeriesFor(OWNER, { id, ...fields, ...SHARE_TOO, startMinutes: LATER_MINUTES }),
  'all in series': async (id: string, fields: SharingFields) => {
    const [next] = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.seriesId, id), gt(events.startAt, new Date())))
      .orderBy(asc(events.startAt))
      .limit(1)
    return updateSeriesOccurrencesFor(OWNER, { eventId: next!.id, fields, ...SHARE_TOO })
  },
} as const
const EACH_PATH = Object.keys(PATHS) as (keyof typeof PATHS)[]

describe('sharing set on a merged series and the sessions left on its sources', () => {
  it.each(EACH_PATH)('a stricter level through %s reaches them, and only that', async (path) => {
    const push = await seedSeries('Push', MONDAY)
    const pull = await seedSeries('Pull', TUESDAY)
    const other = await seedSeries('Swim', THURSDAY)
    const pending = await seedPast(push, MONDAY)
    const done = await seedPast(pull, TUESDAY, { status: 'completed', fixed: true })
    const unrelated = await seedPast(other, THURSDAY)
    const { seriesId } = await merged([push, pull])
    const before = await Promise.all([pending, done].map(session))

    expect(await PATHS[path](seriesId, { visibility: 'private' })).toHaveProperty('data')

    for (const row of before) {
      const { updatedAt } = await session(row.id)
      expect(await session(row.id)).toEqual({ ...row, visibility: 'private', updatedAt })
    }
    expect((await session(unrelated)).visibility).toBe('public')
  })

  it.each(EACH_PATH)('shares switched off through %s go off on them', async (path) => {
    const push = await seedSeries('Push', MONDAY, [note('n1', true), note('n2', true)])
    const pull = await seedSeries('Pull', TUESDAY)
    const blocks = [note('n1', true), note('n2', true)]
    const onDay = await seedPast(push, MONDAY, { details: blocks })
    // From before the series ran on Mondays.
    const offDay = await seedPast(push, THURSDAY, { details: blocks })
    const { seriesId } = await merged([push, pull])

    expect(
      await PATHS[path](seriesId, {
        locationVisible: false,
        descriptionVisible: false,
        details: [note('n1', false), note('n2', true)],
      }),
    ).toHaveProperty('data')

    for (const id of [onDay, offDay]) {
      expect(await session(id)).toMatchObject({
        visibility: 'public',
        locationVisible: false,
        descriptionVisible: false,
      })
      expect(await sharedBlocks(id)).toEqual(['n2'])
    }
  })

  it('a block switched off on its own weekday goes off on a source’s other days too', async () => {
    const push = await seedSeries('Push', MONDAY)
    const pull = await seedSeries('Pull', TUESDAY, [note('p1', true), note('p2', true)])
    const blocks = [note('p1', true), note('p2', true)]
    const onDay = await seedPast(pull, TUESDAY, { details: blocks })
    const offDay = await seedPast(pull, THURSDAY, { details: blocks })
    const { seriesId } = await merged([push, pull])

    const off = [note('p1', false), note('p2', true)]
    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        dayVariants: [{ weekday: TUESDAY, title: 'Pull', details: off }],
      }),
    ).toHaveProperty('data')

    expect(await sharedBlocks(onDay)).toEqual(['p2'])
    expect(await sharedBlocks(offDay)).toEqual(['p2'])
  })

  it('a block the merged series still shares on a weekday stays shared there', async () => {
    const push = await seedSeries('Push', MONDAY, [note('n1', true)])
    const pull = await seedSeries('Pull', TUESDAY)
    const monday = await seedPast(push, MONDAY, { details: [note('n1', true)] })
    const thursday = await seedPast(push, THURSDAY, { details: [note('n1', true)] })
    const { seriesId } = await merged([push, pull])

    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        dayVariants: [
          { weekday: MONDAY, details: [note('n1', false)] },
          { weekday: TUESDAY, title: 'Pull', details: [] },
        ],
      }),
    ).toHaveProperty('data')

    expect(await sharedBlocks(monday)).toEqual([])
    expect(await sharedBlocks(thursday)).toEqual(['n1'])
  })

  // Monday noon in UTC is Monday in the series' zone and Tuesday in Kiritimati.
  it('a zone sent with a save is not kept: weekdays are read in the series’ own', async () => {
    const push = await seedSeries('Push', MONDAY, [note('n1', true)])
    const pull = await seedSeries('Pull', TUESDAY)
    const monday = await seedPast(push, MONDAY, { details: [note('n1', true)] })
    const { seriesId } = await merged([push, pull])

    const sent = { id: seriesId, timeZone: 'Pacific/Kiritimati' }
    expect(await updateSeriesFor(OWNER, sent)).toMatchObject({ data: { timeZone: ZONE } })
    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        dayVariants: [
          { weekday: MONDAY, details: [note('n1', false)] },
          { weekday: TUESDAY, title: 'Pull', details: [note('n1', true)] },
        ],
      }),
    ).toHaveProperty('data')

    expect(await sharedBlocks(monday)).toEqual([])
  })

  it('reaches the sessions of a series merged twice over', async () => {
    const push = await seedSeries('Push', MONDAY)
    const pull = await seedSeries('Pull', TUESDAY)
    const legs = await seedSeries('Legs', WEDNESDAY)
    const past = await seedPast(push, MONDAY)
    const first = await merged([push, pull])
    const { seriesId } = await merged([first.seriesId, legs])

    expect(await updateSeriesFor(OWNER, { id: seriesId, visibility: 'busy' })).toHaveProperty(
      'data',
    )

    expect((await session(past)).visibility).toBe('busy')
  })

  it.each(EACH_PATH)('leaves a stricter one alone through %s, stamp and all', async (path) => {
    const push = await seedSeries('Push', MONDAY)
    const pull = await seedSeries('Pull', TUESDAY)
    const hidden = await seedPast(push, MONDAY, { visibility: 'private' })
    const { seriesId } = await merged([push, pull])
    const before = await session(hidden)

    expect(await PATHS[path](seriesId, { visibility: 'busy' })).toHaveProperty('data')
    expect(await session(hidden)).toEqual(before)

    // A looser level is for the merged series' own sessions.
    expect(await PATHS[path](seriesId, { visibility: 'public' })).toHaveProperty('data')
    expect(await session(hidden)).toEqual(before)
  })

  it.each(EACH_PATH)('a looser level through %s moves its own upcoming ones', async (path) => {
    const push = await seedSeries('Push', MONDAY)
    const pull = await seedSeries('Pull', TUESDAY)
    const past = await seedPast(push, MONDAY)
    const { seriesId } = await merged([push, pull])
    expect(await updateSeriesFor(OWNER, { id: seriesId, visibility: 'busy' })).toHaveProperty(
      'data',
    )
    const upcoming = () =>
      db
        .select()
        .from(events)
        .where(and(eq(events.seriesId, seriesId), gt(events.startAt, new Date())))
        .orderBy(asc(events.startAt))
    const [, byHand, ...rest] = await upcoming()
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, byHand!.id))

    expect(await PATHS[path](seriesId, { visibility: 'friends' })).toHaveProperty('data')

    expect((await upcoming()).map(({ visibility }) => visibility)).toEqual([
      'friends',
      'private',
      ...rest.map(() => 'friends'),
    ])
    expect(await session(past)).toMatchObject({ seriesId: push, visibility: 'busy' })
  })

  it('leaves them alone when the edit refuses a fixed session', async () => {
    const push = await seedSeries('Push', MONDAY)
    const pull = await seedSeries('Pull', TUESDAY)
    const past = await seedPast(push, MONDAY)
    const { seriesId } = await merged([push, pull])
    const [next] = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.seriesId, seriesId), gt(events.startAt, new Date())))
      .orderBy(asc(events.startAt))
      .limit(1)
    await seedPast(seriesId, TUESDAY, { fixed: true })
    const before = await session(past)

    expect(
      await updateSeriesOccurrencesFor(
        OWNER,
        { eventId: next!.id, fields: { visibility: 'private' } },
        { unlessFixed: true },
      ),
    ).toEqual({ error: FIXED_EVENT_ERROR })

    expect(await session(past)).toEqual(before)
  })

  it('keeps it on them after Undo', async () => {
    const push = await seedSeries('Push', MONDAY)
    const pull = await seedSeries('Pull', TUESDAY)
    await db.update(eventSeries).set({ visibility: 'private' }).where(eq(eventSeries.id, pull))
    const past = await seedPast(push, MONDAY)
    const { seriesId, mergeId } = await merged([push, pull])
    // Opened up, then back to the level the merge wrote: Undo is offered again.
    for (const visibility of ['friends', 'private'] as const) {
      expect(await updateSeriesFor(OWNER, { id: seriesId, visibility })).toHaveProperty('data')
    }

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')

    expect(await session(past)).toMatchObject({ seriesId: push, visibility: 'private' })
  })
})
