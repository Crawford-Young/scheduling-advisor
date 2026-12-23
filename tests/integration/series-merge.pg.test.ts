import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Merging series against a real Postgres (cybond-specs#57, slice 2,
// docs/agents/series-and-habits.md): the preview, the merge's one batch and
// its Undo, read back from the tables after every call, then the reads that
// roll a merged series' events up. Only `next/cache`, `server-only` and the
// session (auth(), for the page reads) are mocked. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { and, asc, eq, gt, inArray } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  goals,
  goalSeriesLinks,
  googleEventLinks,
  googleImportCalendars,
  seriesMergeEvents,
  seriesMerges,
  users,
} from '@/db/schema'
import { SERIES_MERGED } from '@/lib/refusals'
import { listSeriesFor } from '@/server/core/reads'
import { createSeriesFor, deleteSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  mergeSeriesFor,
  previewSeriesMergeFor,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { DEFAULT_EVENTS_VIEW, SERIES_EVENTS_FIRST } from '@/lib/events-view'
import { generateEvents } from '@/server/generation'
import { getEventTable } from '@/server/queries/event-table'
import { getSeriesEvents } from '@/server/queries/series-events'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '57000000-0000-4000-8000-000000000057'
const STRANGER = '57000000-0000-4000-8000-000000000058'
const CAL = 'person@example.com'
const ZONE = 'Europe/Berlin'
const SUNDAY = 0
const MONDAY = 1
const TUESDAY = 2
const WEDNESDAY = 3
const FRIDAY = 5
const MINUTES_PER_HOUR = 60
const START_HOUR = 9
const LATER_HOUR = 18
const DURATION_MIN = 30
const LONGER_MIN = 45
const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 24 * MINUTES_PER_HOUR * MS_PER_MINUTE
const DAYS_PER_WEEK = 7
const WEEKS_GENERATED_BEHIND = 3

interface SeedOptions {
  readonly weekdays: number[]
  readonly hour?: number
  readonly durationMin?: number
  readonly userId?: string
  readonly fixed?: boolean
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-57@example.test', name: 'Owner', username: 'pg_57' },
    { id: STRANGER, email: 'pg-58@example.test', name: 'Stranger', username: 'pg_58' },
  ])
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
})

beforeEach(async () => {
  for (const userId of [OWNER, STRANGER]) {
    await db.delete(googleEventLinks).where(eq(googleEventLinks.userId, userId))
    await db.delete(checkIns).where(eq(checkIns.userId, userId))
    await db.delete(goals).where(eq(goals.userId, userId))
    await db.delete(seriesMerges).where(eq(seriesMerges.userId, userId))
    await db.delete(events).where(eq(events.userId, userId))
    await db.update(eventSeries).set({ mergedIntoId: null }).where(eq(eventSeries.userId, userId))
    await db.delete(eventSeries).where(eq(eventSeries.userId, userId))
  }
})

/** A weekly Berlin series through the app's own create. */
async function seedSeries(title: string, options: SeedOptions): Promise<string> {
  const created = await createSeriesFor(options.userId ?? OWNER, {
    title,
    freq: 'weekly',
    weekdays: options.weekdays,
    startMinutes: (options.hour ?? START_HOUR) * MINUTES_PER_HOUR,
    durationMin: options.durationMin ?? DURATION_MIN,
    timeZone: ZONE,
    fixed: options.fixed ?? false,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

interface EventRow {
  readonly id: string
  readonly seriesId: string | null
  readonly title: string
  readonly startAt: Date | null
  readonly status: string
}

async function eventsOf(seriesId: string): Promise<EventRow[]> {
  return db
    .select({
      id: events.id,
      seriesId: events.seriesId,
      title: events.title,
      startAt: events.startAt,
      status: events.status,
    })
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
    .orderBy(asc(events.startAt)) as Promise<EventRow[]>
}

async function seriesRow(id: string): Promise<typeof eventSeries.$inferSelect | undefined> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  return row
}

/** A past pending row of the series, as one the person never marked. */
async function seedPast(seriesId: string, title: string): Promise<string> {
  const startAt = new Date(Date.now() - 2 * DAYS_PER_WEEK * MS_PER_DAY)
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      seriesId,
      title,
      startAt,
      endAt: new Date(startAt.getTime() + DURATION_MIN * MS_PER_MINUTE),
      status: 'pending',
    })
    .returning({ id: events.id })
  return row!.id
}

async function merged(
  seriesIds: string[],
  title = 'Gym',
): Promise<{ id: string; mergeId: string }> {
  const result = await mergeSeriesFor(OWNER, { seriesIds, title })
  if (!('data' in result)) throw new Error(`the merge was refused: ${JSON.stringify(result)}`)
  return { id: result.data.seriesId, mergeId: result.data.mergeId }
}

describe('previewSeriesMergeFor on Postgres (cybond-specs#57)', () => {
  it('names the merge, lays out its week and counts what moves', async () => {
    const push = await seedSeries('Gym - push', { weekdays: [MONDAY, WEDNESDAY], fixed: true })
    const pull = await seedSeries('Gym - pull', { weekdays: [TUESDAY], hour: LATER_HOUR })
    const pushRows = await eventsOf(push)
    const pullRows = await eventsOf(pull)

    const result = await previewSeriesMergeFor(OWNER, { seriesIds: [pull, push] })

    expect(result).toEqual({
      data: {
        name: 'Gym',
        baseTitle: 'Gym - push',
        days: [
          {
            weekday: MONDAY,
            sourceId: push,
            sourceTitle: 'Gym - push',
            title: 'Gym - push',
            startMinutes: START_HOUR * MINUTES_PER_HOUR,
            durationMin: DURATION_MIN,
          },
          {
            weekday: TUESDAY,
            sourceId: pull,
            sourceTitle: 'Gym - pull',
            title: 'Gym - pull',
            startMinutes: LATER_HOUR * MINUTES_PER_HOUR,
            durationMin: DURATION_MIN,
          },
          {
            weekday: WEDNESDAY,
            sourceId: push,
            sourceTitle: 'Gym - push',
            title: 'Gym - push',
            startMinutes: START_HOUR * MINUTES_PER_HOUR,
            durationMin: DURATION_MIN,
          },
        ],
        moving: pushRows.length + pullRows.length,
        fixedMoving: pushRows.length,
        refusals: [],
      },
    })
  })

  it('says why two series that start together, or one from Google Calendar, cannot merge', async () => {
    const push = await seedSeries('Push', { weekdays: [SUNDAY, MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [MONDAY, FRIDAY] })
    const [linkedRow] = await eventsOf(pull)
    await db.insert(googleEventLinks).values({
      userId: OWNER,
      calendarId: CAL,
      googleEventId: 'merge57a',
      kind: 'event',
      eventId: linkedRow!.id,
      etag: '"e1"',
    })

    const preview = await previewSeriesMergeFor(OWNER, { seriesIds: [push, pull] })
    const merge = await mergeSeriesFor(OWNER, { seriesIds: [push, pull], title: 'Gym' })

    expect(preview).toMatchObject({
      data: {
        refusals: [
          '“Pull” comes from Google Calendar.',
          '“Push” and “Pull” both start at the same time on Monday.',
        ],
      },
    })
    expect(merge).toEqual({
      error:
        '“Pull” comes from Google Calendar. “Push” and “Pull” both start at the same time on Monday.',
    })
    expect((await seriesRow(push))!.mergedIntoId).toBeNull()
  })

  it("answers Not found for another person's series", async () => {
    const mine = await seedSeries('Push', { weekdays: [MONDAY] })
    const theirs = await seedSeries('Pull', { weekdays: [TUESDAY], userId: STRANGER })

    expect(await previewSeriesMergeFor(OWNER, { seriesIds: [mine, theirs] })).toEqual({
      error: 'Not found',
    })
    expect(await mergeSeriesFor(OWNER, { seriesIds: [mine, theirs], title: 'Gym' })).toEqual({
      error: 'Not found',
    })
    expect((await seriesRow(theirs))!.mergedIntoId).toBeNull()
  })
})

describe('mergeSeriesFor on Postgres (cybond-specs#57)', () => {
  it('writes the merged series, ends the sources and moves their untouched upcoming events', async () => {
    const push = await seedSeries('Gym - push', { weekdays: [MONDAY, WEDNESDAY] })
    const pull = await seedSeries('Gym - pull', {
      weekdays: [TUESDAY],
      hour: LATER_HOUR,
      durationMin: LONGER_MIN,
    })
    const [completed, checkedIn, ...upcomingPush] = await eventsOf(push)
    const past = await seedPast(push, 'Gym - push')
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, completed!.id))
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checkedIn!.id,
      seriesId: push,
      occurredAt: checkedIn!.startAt!,
      results: [],
    })
    const upcomingPull = await eventsOf(pull)
    const [goal] = await db
      .insert(goals)
      .values({ userId: OWNER, title: 'Strength', kind: 'ongoing', startedOn: '2026-01-01' })
      .returning({ id: goals.id })
    await db.insert(goalSeriesLinks).values({ goalId: goal!.id, userId: OWNER, seriesId: pull })
    const before = Date.now()

    const { id, mergeId } = await merged([push, pull])

    const target = await seriesRow(id)
    expect(target).toMatchObject({
      userId: OWNER,
      title: 'Gym',
      freq: 'weekly',
      weekdays: [MONDAY, TUESDAY, WEDNESDAY],
      startMinutes: START_HOUR * MINUTES_PER_HOUR,
      durationMin: DURATION_MIN,
      timeZone: ZONE,
      mergedIntoId: null,
      dayVariants: [
        { weekday: MONDAY, title: 'Gym - push' },
        {
          weekday: TUESDAY,
          title: 'Gym - pull',
          startMinutes: LATER_HOUR * MINUTES_PER_HOUR,
          durationMin: LONGER_MIN,
        },
        { weekday: WEDNESDAY, title: 'Gym - push' },
      ],
    })
    for (const source of [push, pull]) {
      const row = await seriesRow(source)
      expect(row!.mergedIntoId).toBe(id)
      expect(row!.until!.getTime()).toBeGreaterThanOrEqual(before - 1)
      expect(row!.until!.getTime()).toBeLessThanOrEqual(Date.now())
    }
    const moved = [...upcomingPush, ...upcomingPull].map((row) => row.id).sort()
    expect((await eventsOf(id)).map((row) => row.id).sort()).toEqual(moved)
    expect((await eventsOf(push)).map((row) => row.id).sort()).toEqual(
      [past, completed!.id, checkedIn!.id].sort(),
    )
    const records = await db
      .select({ eventId: seriesMergeEvents.eventId, kind: seriesMergeEvents.kind })
      .from(seriesMergeEvents)
      .where(eq(seriesMergeEvents.mergeId, mergeId))
    expect(records.map((record) => record.eventId).sort()).toEqual(moved)
    expect(records.every((record) => record.kind === 'reparented')).toBe(true)
    const links = await db
      .select({ seriesId: goalSeriesLinks.seriesId })
      .from(goalSeriesLinks)
      .where(eq(goalSeriesLinks.goalId, goal!.id))
    expect(links.map((link) => link.seriesId).sort()).toEqual([pull, id].sort())

    const generated = await generateEvents(OWNER)
    expect(generated).toBe(0)
    expect(await eventsOf(pull)).toEqual([])
  })

  it('catches a source generated behind the others up, onto the merged series', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const cut = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
    const behind = (await eventsOf(pull)).filter((row) => row.startAt! > cut)
    await db.delete(events).where(
      inArray(
        events.id,
        behind.map((row) => row.id),
      ),
    )
    await db.update(eventSeries).set({ generatedThrough: cut }).where(eq(eventSeries.id, pull))

    const { id, mergeId } = await merged([push, pull])

    const rows = await eventsOf(id)
    const tuesdays = rows.filter((row) => row.title === 'Pull')
    expect(tuesdays.filter((row) => row.startAt! > cut).map((row) => row.startAt)).toEqual(
      behind.map((row) => row.startAt),
    )
    const starts = rows.map((row) => row.startAt!.getTime())
    expect(new Set(starts).size).toBe(starts.length)
    const inserted = await db
      .select({ eventId: seriesMergeEvents.eventId, from: seriesMergeEvents.fromSeriesId })
      .from(seriesMergeEvents)
      .where(and(eq(seriesMergeEvents.mergeId, mergeId), eq(seriesMergeEvents.kind, 'inserted')))
    expect(inserted).toHaveLength(behind.length)
    expect(inserted.every((record) => record.from === pull)).toBe(true)
    expect(await generateEvents(OWNER)).toBe(0)
  })
})

describe('undoSeriesMergeFor on Postgres (cybond-specs#57)', () => {
  it('restores every source exactly and removes the merged series', async () => {
    const push = await seedSeries('Gym - push', { weekdays: [MONDAY, WEDNESDAY] })
    const pull = await seedSeries('Gym - pull', { weekdays: [TUESDAY] })
    const [, checkedIn] = await eventsOf(pull)
    const pushBefore = await seriesRow(push)
    const pullBefore = await seriesRow(pull)
    const pushEvents = await eventsOf(push)
    const pullEvents = await eventsOf(pull)
    const { id, mergeId } = await merged([push, pull])
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checkedIn!.id,
      seriesId: id,
      occurredAt: checkedIn!.startAt!,
      results: [],
    })

    const result = await undoSeriesMergeFor(OWNER, { mergeId })

    expect(result).toEqual({ data: { seriesIds: [push, pull] } })
    // Every field as it was but the stamp: a restored source gets a fresh one.
    expect(await seriesRow(push)).toEqual({ ...pushBefore!, updatedAt: expect.any(Date) })
    expect(await seriesRow(pull)).toEqual({ ...pullBefore!, updatedAt: expect.any(Date) })
    expect(await seriesRow(id)).toBeUndefined()
    expect(await eventsOf(push)).toEqual(pushEvents)
    expect(await eventsOf(pull)).toEqual(pullEvents)
    const [checkIn] = await db
      .select({ seriesId: checkIns.seriesId })
      .from(checkIns)
      .where(eq(checkIns.eventId, checkedIn!.id))
    expect(checkIn!.seriesId).toBe(pull)
    expect(await db.select().from(seriesMerges).where(eq(seriesMerges.id, mergeId))).toEqual([])
    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toEqual({ error: 'Not found' })
  })

  it('stays open after a rename and closes once the merged series is edited', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const first = await merged([push, pull])
    await updateSeriesFor(OWNER, { id: first.id, title: 'Training' })

    expect(await undoSeriesMergeFor(OWNER, { mergeId: first.mergeId })).toEqual({
      data: { seriesIds: [push, pull] },
    })

    const second = await merged([push, pull])
    await updateSeriesFor(OWNER, { id: second.id, durationMin: LONGER_MIN })

    expect(await undoSeriesMergeFor(OWNER, { mergeId: second.mergeId })).toEqual({
      error: 'This merge can no longer be undone: the merged series was changed since.',
    })
    expect((await seriesRow(push))!.mergedIntoId).toBe(second.id)
  })

  it('carries the goal links the merged series gained back to every source, and drops lost ones', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const [strength, mobility, cardio] = await db
      .insert(goals)
      .values(
        ['Strength', 'Mobility', 'Cardio'].map((title) => ({
          userId: OWNER,
          title,
          kind: 'ongoing' as const,
          startedOn: '2026-01-01',
        })),
      )
      .returning({ id: goals.id })
    const [strangerGoal] = await db
      .insert(goals)
      .values({ userId: STRANGER, title: 'Theirs', kind: 'ongoing', startedOn: '2026-01-01' })
      .returning({ id: goals.id })
    await db.insert(goalSeriesLinks).values([
      { goalId: strength!.id, userId: OWNER, seriesId: push },
      { goalId: mobility!.id, userId: OWNER, seriesId: pull },
    ])
    const { id, mergeId } = await merged([push, pull])
    // After the merge: Mobility unlinked from the merged series, Cardio linked to it.
    await db
      .delete(goalSeriesLinks)
      .where(and(eq(goalSeriesLinks.goalId, mobility!.id), eq(goalSeriesLinks.seriesId, id)))
    await db.insert(goalSeriesLinks).values({ goalId: cardio!.id, userId: OWNER, seriesId: id })

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')

    const links = await db
      .select({ goalId: goalSeriesLinks.goalId, seriesId: goalSeriesLinks.seriesId })
      .from(goalSeriesLinks)
      .where(eq(goalSeriesLinks.userId, OWNER))
    const linked = (seriesId: string): string[] =>
      links
        .filter((link) => link.seriesId === seriesId)
        .map((link) => link.goalId)
        .sort()
    expect(linked(push)).toEqual([strength!.id, cardio!.id].sort())
    expect(linked(pull)).toEqual([cardio!.id])
    expect(linked(id)).toEqual([])
    expect(strangerGoal).toBeDefined()
    expect(
      await db.select().from(goalSeriesLinks).where(eq(goalSeriesLinks.userId, STRANGER)),
    ).toEqual([])
  })

  it("answers Not found for another person's merge", async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const { id, mergeId } = await merged([push, pull])

    expect(await undoSeriesMergeFor(STRANGER, { mergeId })).toEqual({ error: 'Not found' })
    expect((await seriesRow(push))!.mergedIntoId).toBe(id)
  })
})

// cybond-specs#58: a weekday two series share becomes two times of the merged one.
describe('merging series that share a weekday on Postgres (cybond-specs#58)', () => {
  /** Every event of the series: its id, start, title and slot, in start order. */
  async function slotsOf(seriesId: string): Promise<string[]> {
    const rows = await db
      .select({
        id: events.id,
        startAt: events.startAt,
        title: events.title,
        slot: events.seriesSlot,
      })
      .from(events)
      .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
      .orderBy(asc(events.startAt), asc(events.id))
    return rows.map((row) => `${row.id} ${row.startAt!.toISOString()} ${row.title} #${row.slot}`)
  }

  /** The same rows by weekday, title and slot, each once. */
  async function weekOf(seriesId: string): Promise<string[]> {
    const rows = await db
      .select({ startAt: events.startAt, title: events.title, slot: events.seriesSlot })
      .from(events)
      .where(and(eq(events.userId, OWNER), eq(events.seriesId, seriesId)))
    return [
      ...new Set(rows.map((row) => `${row.startAt!.getUTCDay()} ${row.title} #${row.slot}`)),
    ].sort()
  }

  const seedShared = async (): Promise<{ push: string; pull: string }> => ({
    push: await seedSeries('Push', { weekdays: [MONDAY] }),
    pull: await seedSeries('Pull', { weekdays: [MONDAY, TUESDAY], hour: LATER_HOUR }),
  })

  it('makes the second one an extra time, and a sweep and a rebuild add no twin', async () => {
    const { push, pull } = await seedShared()
    const before = (await eventsOf(push)).length + (await eventsOf(pull)).length

    const { id } = await merged([pull, push])

    const week = [`${MONDAY} Pull #1`, `${MONDAY} Push #0`, `${TUESDAY} Pull #0`]
    expect(await weekOf(id)).toEqual(week)
    expect((await seriesRow(id))!.slots).toEqual([
      {
        slot: 1,
        startMinutes: LATER_HOUR * MINUTES_PER_HOUR,
        durationMin: DURATION_MIN,
        title: 'Pull',
        weekdays: [MONDAY],
      },
    ])
    await generateEvents(OWNER)
    expect(await eventsOf(id)).toHaveLength(before)
    // The merged series' own rule makes the same week again.
    expect(await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })).toHaveProperty('data')
    expect(await weekOf(id)).toEqual(week)
    expect(await eventsOf(id)).toHaveLength(before)
  })

  it('gives every event its own slot back on Undo, and the sources as they were', async () => {
    const { push, pull } = await seedShared()
    const before = {
      push: await slotsOf(push),
      pull: await slotsOf(pull),
      slots: (await seriesRow(pull))!.slots,
    }
    const { id, mergeId } = await merged([push, pull])
    // One done since: it still goes back to its own series, at its own time.
    const [done] = (await eventsOf(id)).filter((row) => row.title === 'Pull')
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, done!.id))

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')

    expect(await slotsOf(push)).toEqual(before.push)
    expect(await slotsOf(pull)).toEqual(before.pull)
    expect((await seriesRow(pull))!.slots).toEqual(before.slots)
    await generateEvents(OWNER)
    expect(await slotsOf(pull)).toEqual(before.pull)
  })

  it('merges a series that has extra times, and never takes a kept number for a new one', async () => {
    const { push, pull } = await seedShared()
    const noon = { startMinutes: 12 * MINUTES_PER_HOUR, durationMin: DURATION_MIN }
    const evening = { startMinutes: 21 * MINUTES_PER_HOUR, durationMin: DURATION_MIN }
    const atNoon = [{ slot: 1, ...noon, title: 'Noon' }]
    await updateSeriesFor(OWNER, { id: push, slots: atNoon, expectedSlots: [] })
    // A fixed event of a time since removed keeps its number, 1.
    const [kept] = (await eventsOf(push)).filter((row) => row.title === 'Noon')
    await db.update(events).set({ fixed: true }).where(eq(events.id, kept!.id))
    await updateSeriesFor(OWNER, {
      id: push,
      slots: [{ slot: 2, ...evening, title: 'Evening' }],
      expectedSlots: atNoon,
    })
    const before = { push: await slotsOf(push), pull: await slotsOf(pull) }

    const { id, mergeId } = await merged([push, pull])

    expect(await weekOf(id)).toEqual([
      `${MONDAY} Evening #3`,
      `${MONDAY} Noon #1`,
      `${MONDAY} Pull #4`,
      `${MONDAY} Push #0`,
      `${TUESDAY} Pull #0`,
    ])
    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')
    expect(await slotsOf(push)).toEqual(before.push)
    expect(await slotsOf(pull)).toEqual(before.pull)
  })

  it('catches an extra time up at its own number', async () => {
    const { push, pull } = await seedShared()
    const rows = (await eventsOf(pull)).length
    const mark = new Date(Date.now() + WEEKS_GENERATED_BEHIND * DAYS_PER_WEEK * MS_PER_DAY)
    await db.delete(events).where(and(eq(events.seriesId, pull), gt(events.startAt, mark)))
    await db.update(eventSeries).set({ generatedThrough: mark }).where(eq(eventSeries.id, pull))

    const { id } = await merged([push, pull])

    expect(await weekOf(id)).toEqual([
      `${MONDAY} Pull #1`,
      `${MONDAY} Push #0`,
      `${TUESDAY} Pull #0`,
    ])
    expect((await eventsOf(id)).filter((row) => row.title === 'Pull')).toHaveLength(rows)
  })
})

describe('a merged-away series on Postgres (cybond-specs#57)', () => {
  it('refuses every series write, in the app and through MCP, and changes nothing', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const [done] = await eventsOf(push)
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, done!.id))
    await merged([push, pull])
    const before = await seriesRow(push)
    const eventsBefore = await eventsOf(push)

    for (const write of [
      () => updateSeriesFor(OWNER, { id: push, title: 'Renamed' }),
      () => updateSeriesFor(OWNER, { id: push, durationMin: LONGER_MIN }),
      () => deleteSeriesFor(OWNER, { id: push, mode: 'keep' }),
      () => deleteSeriesFor(OWNER, { id: push, mode: 'deleteFuture' }),
      () => deleteSeriesFor(OWNER, { id: push, mode: 'deleteFuture' }, { unlessFixed: true }),
      () => updateSeriesOccurrencesFor(OWNER, { eventId: done!.id, fields: { title: 'Renamed' } }),
      () => updateSeriesDayFor(OWNER, { eventId: done!.id, title: 'Renamed' }),
    ]) {
      expect(await write()).toEqual({ error: SERIES_MERGED })
    }
    expect(await seriesRow(push)).toEqual(before)
    expect(await eventsOf(push)).toEqual(eventsBefore)
    // Another person's series id answers Not found, as before.
    expect(await deleteSeriesFor(STRANGER, { id: push, mode: 'keep' })).toEqual({
      error: 'Not found',
    })
  })

  it('keeps a done or checked-in source event the only one on its day through a rebuild', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const [done] = await eventsOf(push)
    const [, checkedIn] = await eventsOf(pull)
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, done!.id))
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: checkedIn!.id,
      seriesId: pull,
      occurredAt: checkedIn!.startAt!,
      results: [],
    })
    const { id } = await merged([push, pull])
    const staying = [done!, checkedIn!]

    // A rule edit rebuilds every upcoming row of the merged series from its
    // rule, at the same times; the sweep runs after it.
    expect(await updateSeriesFor(OWNER, { id, durationMin: LONGER_MIN })).toHaveProperty('data')
    expect(
      await updateSeriesFor(OWNER, { id, weekdays: [MONDAY, TUESDAY, FRIDAY] }),
    ).toHaveProperty('data')
    await generateEvents(OWNER)

    expect((await eventsOf(id)).length).toBeGreaterThan(0)
    const family = [...(await eventsOf(id)), ...(await eventsOf(push)), ...(await eventsOf(pull))]
    for (const row of staying) {
      const sameInstant = family.filter(
        (event) => event.startAt!.getTime() === row.startAt!.getTime(),
      )
      expect(sameInstant.map((event) => event.id)).toEqual([row.id])
    }
  })
})

describe('reads of a merged series on Postgres (cybond-specs#57)', () => {
  it('show only the merged series, with every merged-away series rolled up into it at any depth', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const legs = await seedSeries('Legs', { weekdays: [FRIDAY] })
    const doneAt = new Date(Date.now() - 2 * DAYS_PER_WEEK * MS_PER_DAY)
    const [done] = await db
      .insert(events)
      .values({
        userId: OWNER,
        seriesId: push,
        title: 'Push',
        startAt: doneAt,
        endAt: new Date(doneAt.getTime() + DURATION_MIN * MS_PER_MINUTE),
        status: 'completed',
      })
      .returning({ id: events.id })
    const stranger = await seedSeries('Push', { weekdays: [MONDAY], userId: STRANGER })
    const first = await merged([push, pull], 'Upper')
    const second = await merged([first.id, legs], 'Gym')
    const upcoming = await eventsOf(second.id)
    vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
    const now = new Date()

    const table = await getEventTable({ ...DEFAULT_EVENTS_VIEW, past: true }, now, 'UTC')
    const series = await getSeriesEvents(
      { seriesId: second.id, upcoming: SERIES_EVENTS_FIRST, past: SERIES_EVENTS_FIRST },
      now,
    )

    expect(
      table.recurring.entries.map((entry) => entry.kind === 'series' && entry.series.id),
    ).toEqual([second.id])
    expect(table.recurring.count).toBe(1)
    expect(table.past.entries).toEqual([])
    expect(table.past.count).toBe(0)
    expect(table.weekCounts).toEqual([expect.objectContaining({ seriesId: second.id, count: 1 })])
    expect(series?.past.events.map((event) => event.id)).toEqual([done!.id])
    expect(series?.past.count).toBe(1)
    expect(series?.upcoming.count).toBe(upcoming.length)
    // Another person's series is no part of the family, nor its events.
    expect((await seriesRow(stranger))!.mergedIntoId).toBeNull()
  })

  it('count every event of the family for MCP, and its next start, at any depth', async () => {
    const push = await seedSeries('Push', { weekdays: [MONDAY] })
    const pull = await seedSeries('Pull', { weekdays: [TUESDAY] })
    const legs = await seedSeries('Legs', { weekdays: [FRIDAY] })
    // The earliest upcoming event of all, done, stays on its source.
    const [done] = (await Promise.all([push, pull, legs].map(eventsOf)))
      .flat()
      .sort((a, b) => a.startAt!.getTime() - b.startAt!.getTime())
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, done!.id))
    await seedPast(pull, 'Pull')
    await seedSeries('Push', { weekdays: [MONDAY], userId: STRANGER })
    const first = await merged([push, pull], 'Upper')
    const second = await merged([first.id, legs], 'Gym')
    const family = [
      ...(await eventsOf(second.id)),
      ...(await eventsOf(first.id)),
      ...(await eventsOf(push)),
      ...(await eventsOf(pull)),
      ...(await eventsOf(legs)),
    ]
    const now = Date.now()
    const next = Math.min(
      ...family.map((row) => row.startAt!.getTime()).filter((start) => start >= now),
    )

    const listed = await listSeriesFor(OWNER, {})

    expect(listed).toEqual({
      data: expect.objectContaining({
        series: [
          expect.objectContaining({
            id: second.id,
            occurrenceCount: family.length,
            nextOccurrence: new Date(next).toISOString(),
            mergedFrom: [first.id, legs]
              .sort()
              .map((sourceId) => ({ id: sourceId, name: expect.any(String) })),
          }),
        ],
      }),
    })
    expect(next).toBe(done!.startAt!.getTime())
  })
})
