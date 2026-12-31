import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Merging series that one weekly rule cannot run, or that ended, start later or
// start together (cybond-specs#90), against a real Postgres: what the merge
// tells instead of refusing, what it keeps, and that Undo gives every series
// and session back as it was. Every title here is invented.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, events, eventSeries, seriesMergeEvents, seriesMerges, users } from '@/db/schema'
import { createSeriesFor, deleteSeriesFor, updateSeriesFor } from '@/server/core/series'
import { addToSeriesFor, takeOutOfSeriesFor } from '@/server/core/series-added'
import {
  mergeSeriesFor,
  previewSeriesMergeFor,
  undoSeriesMergeFor,
  undoableMergesFor,
} from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '90000000-0000-4000-8000-000000000091'
const HOUR = 60
const MS_PER_DAY = 86_400_000
const MONDAY = 1
const FRIDAY = 5
const inDays = (days: number): Date => new Date(Date.now() + days * MS_PER_DAY)

type Fields = Record<string, unknown>

async function series(title: string, fields: Fields): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'weekly',
    startMinutes: 9 * HOUR,
    durationMin: 30,
    timeZone: 'UTC',
    ...fields,
  })
  if (!('data' in created)) throw new Error(`not created: ${JSON.stringify(created)}`)
  return created.data.id
}

/** On a day of the month still to come, so its first session is within reach. */
const monthly = (title: string, fields: Fields = {}): Promise<string> =>
  series(title, {
    freq: 'monthly',
    dayOfMonth: Math.min(28, inDays(3).getUTCDate()),
    startMinutes: 12 * HOUR,
    ...fields,
  })
const weekly = (title: string, fields: Fields = {}): Promise<string> =>
  series(title, { weekdays: [MONDAY], ...fields })

async function merge(...seriesIds: string[]): Promise<{ seriesId: string; mergeId: string }> {
  const result = await mergeSeriesFor(OWNER, { seriesIds, title: 'Together' })
  if (!('data' in result)) throw new Error(JSON.stringify(result))
  return result.data
}

const undo = (mergeId: string) => undoSeriesMergeFor(OWNER, { mergeId })
const allEvents = () =>
  db.select().from(events).where(eq(events.userId, OWNER)).orderBy(asc(events.id))
const eventsOf = async (seriesId: string | null) =>
  (await allEvents()).filter((row) => row.seriesId === seriesId)
const rowOf = async (id: string) =>
  (await db.select().from(eventSeries).where(eq(eventSeries.id, id)))[0]!
const shared = ({ visibility, locationVisible, descriptionVisible }: Fields): Fields => ({
  visibility,
  locationVisible,
  descriptionVisible,
})

/** Every series, session and check-in, without the stamps a merge and its Undo move. */
async function shape() {
  const [rows, all, days] = await Promise.all([
    allEvents(),
    db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER)).orderBy(asc(eventSeries.id)),
    db.select().from(checkIns).where(eq(checkIns.userId, OWNER)).orderBy(asc(checkIns.id)),
  ])
  return {
    rows: rows.map((row) => ({ ...row, updatedAt: null })),
    series: all.map((row) => ({ ...row, updatedAt: null })),
    days,
  }
}

/** The events listed under `seriesId` without being its sessions. */
async function listedUnder(seriesId: string): Promise<string[]> {
  const rows = await db
    .select({ id: seriesMergeEvents.eventId, created: seriesMerges.targetCreated })
    .from(seriesMergeEvents)
    .innerJoin(seriesMerges, eq(seriesMerges.id, seriesMergeEvents.mergeId))
    .where(eq(seriesMerges.targetSeriesId, seriesId))
  return rows
    .filter((row) => !row.created)
    .map((row) => row.id)
    .sort()
}

async function oneOff(title: string): Promise<string> {
  const startAt = inDays(5)
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      title,
      startAt,
      endAt: new Date(startAt.getTime() + 30 * 60_000),
      status: 'pending',
    })
    .returning({ id: events.id })
  return row!.id
}

const ids = (rows: readonly { readonly id: string }[]): string[] => rows.map((row) => row.id).sort()

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'pg-91@example.test', name: 'Person' })
})

beforeEach(async () => {
  await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
  await db.delete(seriesMerges).where(eq(seriesMerges.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.update(eventSeries).set({ mergedIntoId: null }).where(eq(eventSeries.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('a series whose rule is not weekdays', () => {
  it('is told, its sessions listed as they are, and no new ones made', async () => {
    const [walk, bills] = [await weekly('Walk'), await monthly('Bills')]
    const [walks, kept] = [await eventsOf(walk), await eventsOf(bills)]
    expect(kept.length).toBeGreaterThan(0)

    const preview = await previewSeriesMergeFor(OWNER, { seriesIds: [walk, bills] })
    expect(preview).toMatchObject({
      data: {
        refusals: [],
        moving: walks.length + kept.length,
        notices: [
          '“Bills” repeats every month, not on set weekdays. Its planned sessions stay in the merged series as they are, and no new ones are made after them.',
        ],
      },
    })
    const { seriesId } = await merge(walk, bills)

    expect(ids(await eventsOf(seriesId))).toEqual(ids(walks))
    expect(await rowOf(seriesId)).toMatchObject({ freq: 'weekly', weekdays: [MONDAY] })
    const loose = await eventsOf(null)
    expect(loose).toEqual(kept.map((row) => ({ ...row, seriesId: null })))
    expect(await listedUnder(seriesId)).toEqual(ids(kept))
    expect((await rowOf(bills)).mergedIntoId).toBe(seriesId)
    expect(await generateEvents(OWNER)).toBe(0)
  })

  it('comes back whole on Undo, a check-in made meanwhile with it', async () => {
    const [walk, bills] = [await weekly('Walk'), await monthly('Bills')]
    const before = await shape()
    const { seriesId, mergeId } = await merge(walk, bills)
    const [session] = await eventsOf(null)
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: session!.id,
      occurredAt: session!.startAt!,
      results: [],
    })
    expect((await undoableMergesFor(OWNER, [seriesId])).get(seriesId)).toBe(mergeId)

    expect(await undo(mergeId)).toHaveProperty('data')

    const after = await shape()
    expect({ ...after, days: [] }).toEqual(before)
    expect(after.days).toMatchObject([{ eventId: session!.id, seriesId: bills }])
    expect(await db.select().from(seriesMerges)).toEqual([])
    expect(await generateEvents(OWNER)).toBe(0)
  })

  it('keeps a checked-in session on it, and an edited or done one through Undo', async () => {
    const [walk, bills] = [await weekly('Walk'), await monthly('Bills')]
    const more = await series('Clean', { weekdays: [FRIDAY], timeZone: 'Asia/Tokyo' })
    const [checked, edited, done] = await eventsOf(more)
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checked!.id,
      seriesId: more,
      occurredAt: checked!.startAt!,
      results: [],
    })
    await db
      .update(events)
      .set({ title: 'Clean twice', remindMinutesBefore: 15, movedFromAt: inDays(1) })
      .where(eq(events.id, edited!.id))
    const before = await shape()

    const { seriesId, mergeId } = await merge(walk, bills, more)

    expect(ids(await eventsOf(more))).toEqual([checked!.id])
    expect(await listedUnder(seriesId)).toContain(edited!.id)
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, done!.id))
    expect(await undo(mergeId)).toHaveProperty('data')
    const after = await shape()
    expect(after).toEqual({
      ...before,
      rows: before.rows.map((row) => (row.id === done!.id ? { ...row, status: 'completed' } : row)),
    })
  })

  it('leaves what the person took out or added themselves as they left it', async () => {
    const [walk, bills] = [await weekly('Walk'), await monthly('Bills')]
    const { seriesId, mergeId } = await merge(walk, bills)
    const [out] = await eventsOf(null)
    const visit = await oneOff('Visit')
    expect(await addToSeriesFor(OWNER, { seriesId, eventIds: [visit] })).toHaveProperty('data')
    expect(await takeOutOfSeriesFor(OWNER, { eventId: out!.id })).toHaveProperty('data')

    expect(await undo(mergeId)).toHaveProperty('data')

    expect(ids(await eventsOf(null))).toEqual([out!.id, visit].sort())
    expect(await listedUnder(walk)).toEqual([visit])
  })

  it('shares each session as the stricter of the two, and Undo gives each its own back', async () => {
    const open = { visibility: 'public', locationVisible: true, descriptionVisible: true }
    const held = { visibility: 'busy', locationVisible: false, descriptionVisible: true }
    for (const [first, second] of [
      [open, held],
      [held, open],
    ]) {
      const [walk, bills] = [await weekly('Walk', first!), await monthly('Bills', second!)]
      const before = await shape()
      const { seriesId, mergeId } = await merge(walk, bills)
      expect(shared(await rowOf(seriesId))).toEqual(held)
      const rows = [...(await eventsOf(seriesId)), ...(await eventsOf(null))]
      expect(rows.map(shared)).toEqual(rows.map(() => held))
      expect(await undo(mergeId)).toHaveProperty('data')
      expect(await shape()).toEqual(before)
      await db.delete(events).where(eq(events.userId, OWNER))
      await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
    }
  })

  it('follows the merged series when the person makes that stricter', async () => {
    const open = { visibility: 'public', locationVisible: true, descriptionVisible: true }
    const [walk, bills] = [await weekly('Walk', open), await monthly('Bills', open)]
    const { seriesId, mergeId } = await merge(walk, bills)
    await updateSeriesFor(OWNER, { id: seriesId, visibility: 'private' })
    expect((await eventsOf(null)).every((row) => row.visibility === 'private')).toBe(true)
    // A series changed since keeps its change, so there is no Undo.
    expect(await undo(mergeId)).toHaveProperty('error')
  })

  it('goes with the merged series when the person deletes the added events too', async () => {
    const [walk, bills] = [await weekly('Walk'), await monthly('Bills')]
    const { seriesId } = await merge(walk, bills)
    const deleted = await deleteSeriesFor(OWNER, {
      id: seriesId,
      mode: 'deleteFuture',
      added: 'delete',
    })
    expect(deleted).toHaveProperty('data')
    expect((await allEvents()).filter((row) => row.startAt! > new Date())).toEqual([])
  })

  it('lends the merged series its rule when none is on set weekdays', async () => {
    const [bills, clean] = [await monthly('Bills'), await monthly('Clean', { startMinutes: 1200 })]
    const before = await shape()
    const { seriesId, mergeId } = await merge(bills, clean)
    expect(await rowOf(seriesId)).toMatchObject({
      freq: 'monthly',
      weekdays: null,
      dayOfMonth: (await rowOf(bills)).dayOfMonth,
    })
    expect(await listedUnder(seriesId)).toEqual(ids(await eventsOf(null)))
    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
  })

  it('is merged again as part of the merged series, and both merges undo', async () => {
    const [walk, bills] = [await weekly('Walk'), await monthly('Bills')]
    const swim = await weekly('Swim', { weekdays: [FRIDAY] })
    const before = await shape()
    const first = await merge(walk, bills)
    const second = await merge(first.seriesId, swim)
    expect(await undo(second.mergeId)).toHaveProperty('data')
    expect(await undo(first.mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
  })
})

describe('a series the merged week cannot hold', () => {
  it('stays as planned in its own time zone', async () => {
    const walk = await weekly('Walk')
    const call = await weekly('Call', { weekdays: [FRIDAY], timeZone: 'Asia/Tokyo' })
    const before = await shape()
    const { seriesId, mergeId } = await merge(walk, call)
    expect(await rowOf(seriesId)).toMatchObject({ timeZone: 'UTC', weekdays: [MONDAY] })
    const planned = before.rows.filter((row) => row.seriesId === call)
    expect(await listedUnder(seriesId)).toEqual(ids(planned))
    expect((await eventsOf(null)).map((row) => row.startAt)).toEqual(
      planned.map((row) => row.startAt),
    )
    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
  })

  it('stays as planned when a day would have too many times', async () => {
    const slots = (from: number) =>
      Array.from({ length: 7 }, (_, index) => ({
        slot: index + 1,
        startMinutes: (from + 1) * HOUR + index * 40,
        durationMin: 10,
      }))
    const walk = await weekly('Walk', { startMinutes: HOUR, slots: slots(1) })
    const drill = await weekly('Drill', { startMinutes: 12 * HOUR, slots: slots(12) })
    const before = await shape()
    const { seriesId, mergeId } = await merge(walk, drill)
    expect(await listedUnder(seriesId)).toEqual(
      ids(before.rows.filter((row) => row.seriesId === drill)),
    )
    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
  })
})

describe('series that differ in when they run', () => {
  it('keeps one time where two start together, and every session already planned', async () => {
    const walk = await weekly('Walk')
    const read = await weekly('Read', { weekdays: [MONDAY, FRIDAY], startMinutes: 9 * HOUR })
    const before = await shape()
    const { seriesId, mergeId } = await merge(walk, read)
    expect(await eventsOf(seriesId)).toHaveLength(before.rows.length)
    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)

    // A month on, each Monday has one new session and each Friday too.
    const again = await merge(walk, read)
    const known = new Set(ids(await eventsOf(again.seriesId)))
    vi.useFakeTimers({ toFake: ['Date'], now: inDays(28) })
    await generateEvents(OWNER)
    vi.useRealTimers()
    const made = (await eventsOf(again.seriesId)).filter((row) => !known.has(row.id))
    const starts = made.map((row) => row.startAt!.getTime())
    expect(new Set(made.map((row) => row.startAt!.getUTCDay()))).toEqual(new Set([MONDAY, FRIDAY]))
    expect(new Set(starts).size).toBe(starts.length)
  })

  it('makes none of a left-out time when its series was generated behind', async () => {
    const walk = await weekly('Walk')
    const read = await weekly('Read')
    const [first, ...rest] = (await eventsOf(read)).sort((a, b) => +a.startAt! - +b.startAt!)
    for (const row of rest) await db.delete(events).where(eq(events.id, row.id))
    await db
      .update(eventSeries)
      .set({ generatedThrough: first!.startAt })
      .where(eq(eventSeries.id, read))
    const lost = (await rowOf(walk)).id < (await rowOf(read)).id ? 'Read' : 'Walk'
    const total = (await allEvents()).length

    const { seriesId, mergeId } = await merge(walk, read)

    const grown = lost === 'Read' ? total : total + rest.length
    expect(await eventsOf(seriesId)).toHaveLength(grown)
    expect(await undo(mergeId)).toHaveProperty('data')
    await generateEvents(OWNER)
    expect(await eventsOf(read)).toHaveLength(rest.length + 1)
  })

  it('takes an ended series for its past, and leaves its end where it was', async () => {
    const [walk, old] = [await weekly('Walk'), await weekly('Old', { weekdays: [FRIDAY] })]
    const until = inDays(-2)
    await db.delete(events).where(eq(events.seriesId, old))
    await db.update(eventSeries).set({ until }).where(eq(eventSeries.id, old))
    const before = await shape()
    const { seriesId, mergeId } = await merge(walk, old)
    expect(await rowOf(seriesId)).toMatchObject({ weekdays: [MONDAY], until: null })
    expect(await rowOf(old)).toMatchObject({ mergedIntoId: seriesId, until })
    expect((await undoableMergesFor(OWNER, [seriesId])).get(seriesId)).toBe(mergeId)
    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
  })

  it('runs to the latest end, and starts one that has not started', async () => {
    const [sooner, latest] = [inDays(20), inDays(40)]
    const walk = await weekly('Walk', { until: sooner.toISOString() })
    const swim = await weekly('Swim', { weekdays: [FRIDAY], until: latest.toISOString() })
    const late = await weekly('Late', {
      weekdays: [3],
      until: latest.toISOString(),
      anchorStartAt: inDays(10),
    })
    const before = await shape()
    const { seriesId, mergeId } = await merge(walk, swim, late)
    expect(ids(await eventsOf(seriesId))).toEqual(ids(before.rows))
    expect((await rowOf(seriesId)).until).toEqual(latest)
    expect(await undo(mergeId)).toHaveProperty('data')
    expect(await shape()).toEqual(before)
  })

  it('refuses a series that is already in another one', async () => {
    const [walk, swim] = [await weekly('Walk'), await weekly('Swim', { weekdays: [FRIDAY] })]
    const read = await weekly('Read', { weekdays: [3] })
    await merge(walk, swim)
    expect(await mergeSeriesFor(OWNER, { seriesIds: [walk, read], title: 'More' })).toEqual({
      error: '“Walk” is already merged into another series.',
    })
  })
})
