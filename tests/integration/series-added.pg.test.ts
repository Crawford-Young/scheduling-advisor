import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Adding one-off events to a series (cybond-specs#46,
// docs/agents/series-and-habits.md), on a real Postgres: the add, its Undo,
// taking one out, what a series' stricter sharing does to its added events,
// and every series write that leaves them alone. The rows are read back after
// each. Only `next/cache` and `server-only` are mocked. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, inArray, isNull } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  seriesMergeEvents,
  seriesMerges,
  users,
} from '@/db/schema'
import { NOT_FOUND } from '@/lib/refusals'
import { createSeriesFor, deleteSeriesFor, updateSeriesFor } from '@/server/core/series'
import {
  ADD_TO_SERIES_LINKED,
  ADD_TO_SERIES_STALE,
  addToSeriesFor,
  takeOutOfSeriesFor,
  undoAddToSeriesFor,
} from '@/server/core/series-added'
import { addedAtDeleteFor } from '@/server/core/series-added-delete'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { mergeSeriesFor, undoableMergesFor, undoSeriesMergeFor } from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '46a00000-0000-4000-8000-000000000046'
const OTHER = '46b00000-0000-4000-8000-000000000046'
const ZONE = 'Europe/Berlin'
const MONDAY = 1
const TUESDAY = 2
const START_MINUTES = 540
const DURATION_MIN = 30
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
const LEAD_MIN = 15
const BLOCK = 'plan'
const OWN_BLOCK = 'own'
/** The add's batch: its first statement locks the person. */
const PERSON_LOCK = 'select "id" from "users"'

type EventRow = typeof events.$inferSelect
type NewEvent = Partial<typeof events.$inferInsert>
type NewSeries = Partial<typeof eventSeries.$inferInsert>

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-46a@example.test', name: 'Owner', username: 'pg_46a' },
    { id: OTHER, email: 'pg-46b@example.test', name: 'Other', username: 'pg_46b' },
  ])
})

beforeEach(async () => {
  for (const userId of [OWNER, OTHER]) {
    await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, userId))
    await db.delete(seriesMerges).where(eq(seriesMerges.userId, userId))
    await db.delete(events).where(eq(events.userId, userId))
    await db.update(eventSeries).set({ mergedIntoId: null }).where(eq(eventSeries.userId, userId))
    await db.delete(eventSeries).where(eq(eventSeries.userId, userId))
  }
})

afterEach(() => {
  restoreFetch()
})

/** A weekly series through the app's own create, then given `set`. */
async function seedSeries(title = 'Run', weekday = MONDAY, set: NewSeries = {}, userId = OWNER) {
  const created = await createSeriesFor(userId, {
    title,
    freq: 'weekly',
    weekdays: [weekday],
    startMinutes: START_MINUTES,
    durationMin: DURATION_MIN,
    timeZone: ZONE,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const { id } = created.data
  if (Object.keys(set).length > 0) {
    await db.update(eventSeries).set(set).where(eq(eventSeries.id, id))
    const { visibility, locationVisible, descriptionVisible } = set
    if (visibility !== undefined) {
      await db
        .update(events)
        .set({ visibility, locationVisible, descriptionVisible })
        .where(eq(events.seriesId, id))
    }
  }
  return id
}

const OPEN = { visibility: 'public', locationVisible: true, descriptionVisible: true } as const
const FRIENDS = { visibility: 'friends', locationVisible: true, descriptionVisible: true } as const

/** A one-off two days from now, open to everyone unless told otherwise. */
async function seedEvent(set: NewEvent = {}, userId = OWNER): Promise<EventRow> {
  const startAt = new Date(Date.now() + 2 * DAY_MS)
  const [row] = await db
    .insert(events)
    .values({
      userId,
      title: 'Park run',
      startAt,
      endAt: new Date(startAt.getTime() + HOUR_MS),
      location: 'North park',
      description: 'Bring water',
      remindMinutesBefore: LEAD_MIN,
      ...OPEN,
      ...set,
    })
    .returning()
  return row!
}

async function eventOf(id: string): Promise<EventRow | undefined> {
  const [row] = await db.select().from(events).where(eq(events.id, id))
  return row
}

async function sharingOf(id: string) {
  const row = await eventOf(id)
  return [row?.visibility, row?.locationVisible, row?.descriptionVisible]
}

/** Adds `ids` to the series and answers the record's id. */
async function add(seriesId: string, ...ids: string[]): Promise<string> {
  const result = await addToSeriesFor(OWNER, { seriesId, eventIds: ids })
  if (!('data' in result)) throw new Error(`not added: ${JSON.stringify(result.error)}`)
  return result.data.mergeId
}

/** The events listed as added, with the series each record names. */
async function members(): Promise<{ eventId: string; seriesId: string }[]> {
  return db
    .select({ eventId: seriesMergeEvents.eventId, seriesId: seriesMerges.targetSeriesId })
    .from(seriesMergeEvents)
    .innerJoin(seriesMerges, eq(seriesMerges.id, seriesMergeEvents.mergeId))
    .where(eq(seriesMerges.targetCreated, false))
    .orderBy(asc(seriesMergeEvents.eventId))
}

async function checkIn(event: EventRow): Promise<void> {
  await db
    .insert(checkIns)
    .values({ userId: event.userId, eventId: event.id, occurredAt: new Date(), results: [] })
}

describe('adding events to a series', () => {
  it('keeps each event a one-off as it was, and records it under the series', async () => {
    const seriesId = await seedSeries('Run', MONDAY, OPEN)
    const one = await seedEvent()
    const two = await seedEvent({ title: 'Hill run' })
    const sessions = await db.select().from(events).where(eq(events.seriesId, seriesId))

    const result = await addToSeriesFor(OWNER, { seriesId, eventIds: [one.id, two.id] })

    expect(result).toEqual({ data: { mergeId: expect.any(String), seriesId, count: 2 } })
    expect(await eventOf(one.id)).toEqual(one)
    expect(await eventOf(two.id)).toEqual(two)
    expect(await members()).toEqual(
      [one.id, two.id].sort().map((eventId) => ({ eventId, seriesId })),
    )
    expect(await db.select().from(events).where(eq(events.seriesId, seriesId))).toEqual(sessions)
  })

  it('takes the stricter of the event’s sharing and the series’, part by part', async () => {
    const seriesId = await seedSeries('Run', MONDAY, {
      visibility: 'friends',
      locationVisible: false,
      descriptionVisible: true,
    })
    const open = await seedEvent()
    const strict = await seedEvent({ visibility: 'private', descriptionVisible: false })

    await add(seriesId, open.id, strict.id)

    expect(await sharingOf(open.id)).toEqual(['friends', false, true])
    expect(await sharingOf(strict.id)).toEqual(['private', false, false])
  })

  it('keeps both when the series has a session at that very time', async () => {
    const seriesId = await seedSeries()
    const [session] = await db
      .select()
      .from(events)
      .where(eq(events.seriesId, seriesId))
      .orderBy(asc(events.startAt))
      .offset(1)
      .limit(1)
    const event = await seedEvent({ startAt: session!.startAt, endAt: session!.endAt })

    await add(seriesId, event.id)

    expect(await eventOf(session!.id)).toEqual(session)
    expect((await eventOf(event.id))?.startAt).toEqual(session!.startAt)
  })

  it.each<[string, () => Promise<EventRow>, string]>([
    ['past', () => seedEvent({ startAt: new Date(Date.now() - DAY_MS), endAt: null }), 'started'],
    [
      'under way',
      () =>
        seedEvent({
          startAt: new Date(Date.now() - HOUR_MS),
          endAt: new Date(Date.now() + HOUR_MS),
        }),
      'started',
    ],
    ['with no time', () => seedEvent({ startAt: null, endAt: null }), 'no date'],
    ['done', () => seedEvent({ status: 'completed' }), 'done'],
    [
      'checked in',
      async () => {
        const event = await seedEvent()
        await checkIn(event)
        return event
      },
      'check-in',
    ],
    ['from Google Calendar', () => seedLinked(), 'Google Calendar'],
  ])('refuses an event that is %s, and writes nothing', async (_which, seed, word) => {
    const seriesId = await seedSeries()
    const event = await seed()
    const fine = await seedEvent({ title: 'Hill run' })

    const result = await addToSeriesFor(OWNER, { seriesId, eventIds: [fine.id, event.id] })

    expect(result).toEqual({ error: expect.stringContaining(word) })
    expect(result).toEqual({ error: expect.stringContaining('Park run') })
    expect(await members()).toEqual([])
    expect(await eventOf(event.id)).toEqual(event)
    expect(await eventOf(fine.id)).toEqual(fine)
  })

  it('refuses an event already added to any series, and one of a series', async () => {
    const run = await seedSeries()
    const swim = await seedSeries('Swim', TUESDAY)
    const event = await seedEvent()
    await add(run, event.id)
    const [session] = await db.select().from(events).where(eq(events.seriesId, swim)).limit(1)

    for (const id of [event.id, session!.id]) {
      expect(await addToSeriesFor(OWNER, { seriesId: swim, eventIds: [id] })).toEqual({
        error: expect.stringContaining('already in a series'),
      })
    }
    expect(await members()).toEqual([{ eventId: event.id, seriesId: run }])
  })

  it('refuses another person’s event, and another person’s series', async () => {
    const mine = await seedSeries()
    const theirs = await seedSeries('Swim', TUESDAY, {}, OTHER)
    const myEvent = await seedEvent()
    const theirEvent = await seedEvent({}, OTHER)

    for (const input of [
      { seriesId: mine, eventIds: [theirEvent.id] },
      { seriesId: mine, eventIds: [myEvent.id, theirEvent.id] },
      { seriesId: theirs, eventIds: [myEvent.id] },
    ]) {
      expect(await addToSeriesFor(OWNER, input)).toEqual({ error: NOT_FOUND })
    }
    expect(await members()).toEqual([])
    expect(await eventOf(theirEvent.id)).toEqual(theirEvent)
    expect(await eventOf(myEvent.id)).toEqual(myEvent)
  })

  it('refuses a series Google Calendar keeps, and one merged into another', async () => {
    const run = await seedSeries()
    const swim = await seedSeries('Swim', TUESDAY)
    const linked = await seedSeries('Row')
    await link({ kind: 'series', seriesId: linked })
    const merged = await mergeSeriesFor(OWNER, { seriesIds: [run, swim], title: 'Sport' })
    expect(merged).toHaveProperty('data')
    const event = await seedEvent()

    expect(await addToSeriesFor(OWNER, { seriesId: linked, eventIds: [event.id] })).toEqual({
      error: ADD_TO_SERIES_LINKED,
    })
    expect(await addToSeriesFor(OWNER, { seriesId: run, eventIds: [event.id] })).toEqual({
      error: expect.stringContaining('merged'),
    })
    expect(await members()).toEqual([])
  })
})

const CALENDAR = 'calendar-46@example.test'

async function link(
  set: Pick<typeof googleEventLinks.$inferInsert, 'kind' | 'eventId' | 'seriesId'>,
): Promise<void> {
  await db
    .insert(googleImportCalendars)
    .values({ userId: OWNER, calendarId: CALENDAR, summary: 'Work', accessRole: 'owner' })
    .onConflictDoNothing()
  await db.insert(googleEventLinks).values({
    userId: OWNER,
    calendarId: CALENDAR,
    googleEventId: `g-${crypto.randomUUID()}`,
    etag: 'e',
    ...set,
  })
}

async function seedLinked(): Promise<EventRow> {
  const event = await seedEvent()
  await link({ kind: 'event', eventId: event.id })
  return event
}

describe('undoing an add', () => {
  it('gives each event its own sharing back and takes it out', async () => {
    const seriesId = await seedSeries('Run', MONDAY, { visibility: 'private' })
    const open = await seedEvent()
    const friends = await seedEvent(FRIENDS)
    const mergeId = await add(seriesId, open.id, friends.id)
    expect(await sharingOf(open.id)).toEqual(['private', false, false])

    expect(await undoAddToSeriesFor(OWNER, { mergeId })).toEqual({ data: { count: 2 } })

    expect(await eventOf(open.id)).toEqual(open)
    expect(await eventOf(friends.id)).toEqual(friends)
    expect(await members()).toEqual([])
    expect(await undoAddToSeriesFor(OWNER, { mergeId })).toEqual({ error: NOT_FOUND })
  })

  it('keeps the stricter sharing once the series was made stricter since', async () => {
    const seriesId = await seedSeries('Run', MONDAY, FRIENDS)
    const open = await seedEvent()
    // Already as strict as the series becomes: the save has nothing to write on it.
    const strict = await seedEvent({ visibility: 'private' })
    const mergeId = await add(seriesId, open.id, strict.id)
    await updateSeriesFor(OWNER, { id: seriesId, visibility: 'private' })
    expect(await sharingOf(open.id)).toEqual(['private', true, true])

    await undoAddToSeriesFor(OWNER, { mergeId })

    expect(await sharingOf(open.id)).toEqual(['private', true, true])
    expect(await sharingOf(strict.id)).toEqual(['private', true, true])
  })

  it('keeps it even for an event the stricter save did not have to write', async () => {
    const seriesId = await seedSeries('Run', MONDAY, {
      visibility: 'private',
      locationVisible: true,
      descriptionVisible: true,
    })
    const open = await seedEvent({ locationVisible: false })
    const mergeId = await add(seriesId, open.id)
    await updateSeriesFor(OWNER, { id: seriesId, locationVisible: false })

    await undoAddToSeriesFor(OWNER, { mergeId })

    expect(await sharingOf(open.id)).toEqual(['private', false, true])
  })

  it('gives the sharing back after a looser save of the series', async () => {
    const seriesId = await seedSeries('Run', MONDAY, { visibility: 'private' })
    const event = await seedEvent()
    const mergeId = await add(seriesId, event.id)
    await updateSeriesFor(OWNER, { id: seriesId, visibility: 'friends' })
    expect(await sharingOf(event.id)).toEqual(['private', false, false])

    await undoAddToSeriesFor(OWNER, { mergeId })

    expect(await eventOf(event.id)).toEqual(event)
  })

  it('is the owner’s alone, and never undoes a merge', async () => {
    const run = await seedSeries()
    const swim = await seedSeries('Swim', TUESDAY)
    const event = await seedEvent()
    const mergeId = await add(run, event.id)
    expect(await undoAddToSeriesFor(OTHER, { mergeId })).toEqual({ error: NOT_FOUND })
    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toEqual({ error: NOT_FOUND })
    const merged = await mergeSeriesFor(OWNER, { seriesIds: [run, swim], title: 'Sport' })
    if (!('data' in merged)) throw new Error('not merged')
    expect(await undoAddToSeriesFor(OWNER, { mergeId: merged.data.mergeId })).toEqual({
      error: NOT_FOUND,
    })
    expect(await members()).toHaveLength(1)
  })
})

describe('taking an event out', () => {
  it('leaves it a one-off with the stricter sharing, and the others in', async () => {
    const seriesId = await seedSeries('Run', MONDAY, { visibility: 'private' })
    const out = await seedEvent()
    const stays = await seedEvent()
    const mergeId = await add(seriesId, out.id, stays.id)

    expect(await takeOutOfSeriesFor(OWNER, { eventId: out.id })).toEqual({
      data: { eventId: out.id },
    })

    expect(await members()).toEqual([{ eventId: stays.id, seriesId }])
    expect(await sharingOf(out.id)).toEqual(['private', false, false])
    // The Undo of the add no longer reaches it.
    await undoAddToSeriesFor(OWNER, { mergeId })
    expect(await sharingOf(out.id)).toEqual(['private', false, false])
    expect(await sharingOf(stays.id)).toEqual(['public', true, true])
  })

  it('lets it be added again, to another series', async () => {
    const run = await seedSeries()
    const swim = await seedSeries('Swim', TUESDAY)
    const event = await seedEvent()
    await add(run, event.id)
    await takeOutOfSeriesFor(OWNER, { eventId: event.id })

    await add(swim, event.id)

    expect(await members()).toEqual([{ eventId: event.id, seriesId: swim }])
  })

  it('refuses one that was never added, another person’s, and a merged session', async () => {
    const run = await seedSeries()
    const swim = await seedSeries('Swim', TUESDAY)
    const event = await seedEvent()
    await add(run, event.id)
    const loose = await seedEvent()
    await mergeSeriesFor(OWNER, { seriesIds: [run, swim], title: 'Sport' })
    const [moved] = await db
      .select({ id: seriesMergeEvents.eventId })
      .from(seriesMergeEvents)
      .innerJoin(seriesMerges, eq(seriesMerges.id, seriesMergeEvents.mergeId))
      .where(eq(seriesMerges.targetCreated, true))
      .limit(1)

    expect(await takeOutOfSeriesFor(OTHER, { eventId: event.id })).toEqual({ error: NOT_FOUND })
    expect(await takeOutOfSeriesFor(OWNER, { eventId: loose.id })).toEqual({ error: NOT_FOUND })
    expect(await takeOutOfSeriesFor(OWNER, { eventId: moved!.id })).toEqual({ error: NOT_FOUND })
    expect(await members()).toHaveLength(1)
  })
})

describe('making the series stricter', () => {
  const at = (days: number) => ({
    startAt: new Date(Date.now() + days * DAY_MS),
    endAt: new Date(Date.now() + days * DAY_MS + HOUR_MS),
  })

  it('reaches every event added to it, past and completed ones too, in every part', async () => {
    const seriesId = await seedSeries('Run', MONDAY, OPEN)
    const upcoming = await seedEvent()
    const done = await seedEvent()
    const past = await seedEvent()
    const loose = await seedEvent()
    await add(seriesId, upcoming.id, done.id, past.id)
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, done.id))
    await db.update(events).set(at(-1)).where(eq(events.id, past.id))

    await updateSeriesFor(OWNER, {
      id: seriesId,
      visibility: 'friends',
      locationVisible: false,
      descriptionVisible: false,
    })

    for (const { id } of [upcoming, done, past]) {
      expect(await sharingOf(id)).toEqual(['friends', false, false])
    }
    expect(await sharingOf(loose.id)).toEqual(['public', true, true])
  })

  it('goes with a change of the rule in the same save', async () => {
    const seriesId = await seedSeries('Run', MONDAY, OPEN)
    const event = await seedEvent()
    await add(seriesId, event.id)

    const saved = await updateSeriesFor(OWNER, {
      id: seriesId,
      weekdays: [TUESDAY],
      visibility: 'private',
    })

    expect(saved).toHaveProperty('data')
    const after = await eventOf(event.id)
    expect(after).toEqual({ ...event, visibility: 'private', updatedAt: after!.updatedAt })
  })

  it('goes with an "All in series" save made from one of its sessions', async () => {
    const seriesId = await seedSeries('Run', MONDAY, OPEN)
    const event = await seedEvent()
    await add(seriesId, event.id)
    const [session] = await db
      .select()
      .from(events)
      .where(eq(events.seriesId, seriesId))
      .orderBy(asc(events.startAt))
      .offset(1)
      .limit(1)

    const saved = await updateSeriesOccurrencesFor(OWNER, {
      eventId: session!.id,
      fields: { title: 'Morning run', visibility: 'friends', locationVisible: false },
    })

    expect(saved).toHaveProperty('data')
    const after = await eventOf(event.id)
    expect(after).toEqual({
      ...event,
      visibility: 'friends',
      locationVisible: false,
      updatedAt: after!.updatedAt,
    })
  })

  it('never makes one looser, and leaves one already stricter as it is', async () => {
    const seriesId = await seedSeries('Run', MONDAY, { visibility: 'private' })
    const event = await seedEvent()
    await add(seriesId, event.id)
    const held = await eventOf(event.id)

    await updateSeriesFor(OWNER, { id: seriesId, ...OPEN })
    await updateSeriesFor(OWNER, { id: seriesId, visibility: 'friends' })

    expect(await eventOf(event.id)).toEqual(held)
  })

  it('switches off the share of a block the event has in common with the series', async () => {
    const block = { id: BLOCK, kind: 'note' as const, text: 'Easy pace', shared: true }
    const seriesId = await seedSeries('Run', MONDAY, { ...OPEN, details: [block] })
    const own = { ...block, id: OWN_BLOCK }
    const event = await seedEvent({ details: [block, own] })
    await add(seriesId, event.id)

    await updateSeriesFor(OWNER, {
      id: seriesId,
      details: [{ ...block, shared: false }],
      detailsSharedChanged: [BLOCK],
    })

    expect((await eventOf(event.id))?.details).toEqual([{ ...block, shared: false }, own])
  })
})

describe('the series’ other writes', () => {
  it('leave an added event as it is: a rule edit, "All in series", generation', async () => {
    const seriesId = await seedSeries('Run', MONDAY, OPEN)
    const event = await seedEvent({ title: 'Run' })
    await add(seriesId, event.id)

    await updateSeriesFor(OWNER, {
      id: seriesId,
      title: 'Jog',
      weekdays: [TUESDAY],
      startMinutes: START_MINUTES + DURATION_MIN,
      remindMinutesBefore: 5,
      fixed: true,
      tracked: true,
      weeklyTarget: 1,
    })
    expect(await eventOf(event.id)).toEqual(event)

    await updateSeriesFor(OWNER, { id: seriesId, fixed: false })
    const [session] = await db.select().from(events).where(eq(events.seriesId, seriesId)).limit(1)
    await updateSeriesOccurrencesFor(OWNER, {
      eventId: session!.id,
      fields: { title: 'Walk', location: 'Lake' },
    })
    expect(await eventOf(event.id)).toEqual(event)

    await db
      .update(eventSeries)
      .set({ generatedThrough: new Date(Date.now() + DAY_MS) })
      .where(eq(eventSeries.id, seriesId))
    await generateEvents(OWNER)
    expect(await eventOf(event.id)).toEqual(event)
    expect(await members()).toEqual([{ eventId: event.id, seriesId }])
  })

  it('"All in series" finds no series from an added event', async () => {
    const seriesId = await seedSeries('Run', MONDAY, OPEN)
    const event = await seedEvent()
    await add(seriesId, event.id)

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: event.id,
      fields: { title: 'Walk' },
    })

    expect(result).toHaveProperty('error')
    expect(await eventOf(event.id)).toEqual(event)
  })
})

describe('deleting the series', () => {
  async function seedKinds() {
    const seriesId = await seedSeries('Run', MONDAY, OPEN)
    const upcoming = await seedEvent({ title: 'Park run' })
    const done = await seedEvent({ title: 'Hill run' })
    const checked = await seedEvent({ title: 'Lake run' })
    const fixed = await seedEvent({ title: 'City run', fixed: true })
    const out = await seedEvent({ title: 'Beach run' })
    const gone = await seedEvent({ title: 'Wood run' })
    await add(seriesId, upcoming.id, done.id, checked.id, fixed.id, out.id, gone.id)
    await db.update(events).set({ status: 'completed' }).where(eq(events.id, done.id))
    await checkIn(checked)
    await takeOutOfSeriesFor(OWNER, { eventId: out.id })
    await db.delete(events).where(eq(events.id, gone.id))
    return { seriesId, upcoming, done, checked, fixed, out }
  }

  it('counts what is listed under it, and names what "delete them too" keeps', async () => {
    const { seriesId } = await seedKinds()

    expect(await addedAtDeleteFor(OWNER, seriesId)).toEqual({
      count: 4,
      deletable: 1,
      kept: ['City run', 'Hill run', 'Lake run'],
    })
    expect(await addedAtDeleteFor(OTHER, seriesId)).toEqual({ count: 0, deletable: 0, kept: [] })
  })

  it.each(['keep', 'deleteFuture'] as const)('keeps every added event (%s)', async (mode) => {
    const { seriesId, upcoming, done, checked, fixed } = await seedKinds()

    const result = await deleteSeriesFor(OWNER, { id: seriesId, mode })

    expect(result).toEqual({ data: { success: true, added: { kept: 4, deleted: 0 } } })
    for (const { id } of [upcoming, done, checked, fixed]) expect(await eventOf(id)).toBeDefined()
    expect(await members()).toEqual([])
  })

  it('deletes the upcoming pending ones with no check-in when told to', async () => {
    const { seriesId, upcoming, done, checked, fixed, out } = await seedKinds()

    const result = await deleteSeriesFor(OWNER, { id: seriesId, mode: 'keep', added: 'delete' })

    expect(result).toEqual({ data: { success: true, added: { kept: 3, deleted: 1 } } })
    expect(await eventOf(upcoming.id)).toBeUndefined()
    for (const { id } of [done, checked, fixed, out]) expect(await eventOf(id)).toBeDefined()
  })

  it('deletes nothing of another person’s series', async () => {
    const { seriesId, upcoming } = await seedKinds()

    const input = { id: seriesId, mode: 'deleteFuture', added: 'delete' }

    expect(await deleteSeriesFor(OTHER, input)).toEqual({ error: NOT_FOUND })
    expect(await eventOf(upcoming.id)).toBeDefined()
    expect(await members()).toHaveLength(5)
  })

  it('leaves events added to a series since merged into it as one-offs', async () => {
    const run = await seedSeries('Run', MONDAY, OPEN)
    const swim = await seedSeries('Swim', TUESDAY, OPEN)
    const event = await seedEvent()
    await add(run, event.id)
    const merged = await mergeSeriesFor(OWNER, { seriesIds: [run, swim], title: 'Sport' })
    if (!('data' in merged)) throw new Error('not merged')

    // The merged-away series is not the one to delete: nothing goes.
    await deleteSeriesFor(OWNER, { id: run, mode: 'keep', added: 'delete' })
    expect(await members()).toHaveLength(1)
    const result = await deleteSeriesFor(OWNER, { id: merged.data.seriesId, mode: 'keep' })

    expect(result).toEqual({ data: { success: true, added: { kept: 1, deleted: 0 } } })
    expect(await eventOf(event.id)).toBeDefined()
    expect(await members()).toEqual([])
  })
})

describe('merging a series that has added events', () => {
  async function seedMerge(runSharing: NewSeries, swimSharing: NewSeries) {
    const run = await seedSeries('Run', MONDAY, runSharing)
    const swim = await seedSeries('Swim', TUESDAY, swimSharing)
    const event = await seedEvent()
    const addId = await add(run, event.id)
    const merged = await mergeSeriesFor(OWNER, { seriesIds: [run, swim], title: 'Sport' })
    if (!('data' in merged)) throw new Error('not merged')
    return { run, swim, event, addId, target: merged.data.seriesId, mergeId: merged.data.mergeId }
  }

  it('takes them along: counted under the merged series, still one-offs', async () => {
    const { event, target, run } = await seedMerge(OPEN, OPEN)

    expect(await eventOf(event.id)).toEqual(event)
    expect(await members()).toEqual([{ eventId: event.id, seriesId: run }])
    expect((await addedAtDeleteFor(OWNER, target)).count).toBe(1)
  })

  it('holds them to the merged series’ sharing, for good', async () => {
    const { event, addId } = await seedMerge(OPEN, { visibility: 'private' })

    expect(await sharingOf(event.id)).toEqual(['private', false, false])
    await undoAddToSeriesFor(OWNER, { mergeId: addId })
    expect(await sharingOf(event.id)).toEqual(['private', false, false])
  })

  it('follows the merged series when it is made stricter', async () => {
    const { event, target } = await seedMerge(OPEN, OPEN)

    await updateSeriesFor(OWNER, { id: target, visibility: 'friends' })

    expect(await sharingOf(event.id)).toEqual(['friends', true, true])
  })

  it('does not stand in the way of the merge’s Undo, which puts them back', async () => {
    const { event, run, target, mergeId } = await seedMerge(OPEN, OPEN)
    const second = await seedEvent({ title: 'Relay' })
    await add(target, second.id)
    expect(await undoableMergesFor(OWNER, [target, run])).toEqual(new Map([[target, mergeId]]))

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')

    expect((await addedAtDeleteFor(OWNER, run)).count).toBe(2)
    expect(await eventOf(event.id)).toEqual(event)
    expect(await eventOf(second.id)).toEqual(second)
  })

  it('is not marked by a stricter save of a series that only has added events', async () => {
    const { run, event } = await seedMerge(OPEN, OPEN)
    const [record] = await db
      .select()
      .from(seriesMerges)
      .where(and(eq(seriesMerges.targetSeriesId, run), eq(seriesMerges.targetCreated, false)))

    expect(record!.sources).toEqual([
      expect.objectContaining({
        seriesId: run,
        sharingBefore: [expect.objectContaining({ eventId: event.id })],
      }),
    ])
    expect(record!.sources[0]).not.toHaveProperty('sharingSet')
  })
})

describe('a write that lands between the read and the batch', () => {
  it('a stricter save of the series: the add takes it', async () => {
    const seriesId = await seedSeries('Run', MONDAY, OPEN)
    const event = await seedEvent()
    const ran = justBefore(PERSON_LOCK, () =>
      updateSeriesFor(OWNER, { id: seriesId, visibility: 'private' }),
    )

    await add(seriesId, event.id)

    expect(ran()).toBe(true)
    expect(await sharingOf(event.id)).toEqual(['private', true, true])
  })

  it('an add before a stricter save’s batch: the save reaches it', async () => {
    const seriesId = await seedSeries('Run', MONDAY, OPEN)
    const event = await seedEvent()
    const ran = justBefore('update "event_series"', () => add(seriesId, event.id))

    await updateSeriesFor(OWNER, { id: seriesId, visibility: 'private' })

    expect(ran()).toBe(true)
    expect(await sharingOf(event.id)).toEqual(['private', true, true])
  })

  it.each<[string, (seriesId: string, event: EventRow) => Promise<unknown>]>([
    ['the series deleted', (id) => deleteSeriesFor(OWNER, { id, mode: 'keep' })],
    ['the event checked in', (_id, event) => checkIn(event)],
    ['the event deleted', (_id, event) => db.delete(events).where(eq(events.id, event.id))],
    ['the event added elsewhere', async (_id, event) => add(await seedSeries('Swim'), event.id)],
  ])('%s: the add writes nothing and says to try again', async (_which, change) => {
    const seriesId = await seedSeries('Run', MONDAY, { visibility: 'private' })
    const event = await seedEvent()
    let after: unknown
    const ran = justBefore(PERSON_LOCK, async () => {
      await change(seriesId, event)
      after = await eventOf(event.id)
    })

    const result = await addToSeriesFor(OWNER, { seriesId, eventIds: [event.id] })

    expect(ran()).toBe(true)
    expect(result).toEqual({ error: ADD_TO_SERIES_STALE })
    expect(await eventOf(event.id)).toEqual(after)
    expect((await members()).filter((row) => row.seriesId === seriesId)).toEqual([])
  })

  it('a stricter save before the Undo’s batch: the stricter sharing stays', async () => {
    const seriesId = await seedSeries('Run', MONDAY, FRIENDS)
    const event = await seedEvent()
    const mergeId = await add(seriesId, event.id)
    const ran = justBefore('select "id" from "event_series"', () =>
      updateSeriesFor(OWNER, { id: seriesId, visibility: 'private' }),
    )

    await undoAddToSeriesFor(OWNER, { mergeId })

    expect(ran()).toBe(true)
    expect(await sharingOf(event.id)).toEqual(['private', true, true])
  })
})

it('no added event is ever one of a series', async () => {
  const seriesId = await seedSeries()
  const event = await seedEvent()
  await add(seriesId, event.id)
  const rows = await db
    .select({ id: events.id })
    .from(events)
    .where(and(inArray(events.id, [event.id]), isNull(events.seriesId)))
  expect(rows).toHaveLength(1)
})
