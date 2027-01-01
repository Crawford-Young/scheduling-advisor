import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// The MCP write tools against a real Postgres (docs/agents/testing-and-qa.md,
// "Postgres integration tests"), through the app's own neon-http client
// pointed at the e2e Neon shim. Two kinds of case, and each reads the rows
// back: a refusal must leave them as they were.
// - Through the in-process MCP server (so the scope check, the schema and the
//   tool's own read run too): what each tool stores, and what it refuses.
//   There a read in front of the write answers most refusals.
// - The write statement as the one that refuses (from "Everything above goes
//   through the tools" down): the core called with the tools' own option or
//   another user's ids, a row of another user's planted where only that
//   statement reaches it, or the row changed between the reads and the write
//   (`justBefore`).

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { calendarPrefs, checkIns, dayRatings, events, eventSeries, goals, users } from '@/db/schema'
import { SESSION_CHECK_IN_ERROR, WHOLE_EVENT_ITEM_ID } from '@/lib/day-check-in'
import { FUTURE_DATE_ERROR, RATING_EDIT_DAYS_BACK, STALE_DATE_ERROR } from '@/lib/day-rating'
import { NO_TIME } from '@/lib/refusals'
import { canonicalSeriesTimeZone } from '@/lib/schemas/series'
import type { CheckInResults } from '@/lib/schemas/session-plan'
import {
  CHECK_IN_WINDOW_DAYS,
  CHECK_IN_WINDOW_ERROR,
  FIXED_DIDNT_ERROR,
} from '@/server/core/check-ins'
import {
  FIXED_EVENT_ERROR,
  createEventFor,
  deleteEventFor,
  updateEventFor,
  type WriteOptions,
} from '@/server/core/events'
import { getHabitsFor, getScheduleFor } from '@/server/core/reads'
import { SERIES_FIXED, createSeriesFor, deleteSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { getWriteTargetFor } from '@/server/core/write-guard'
import type { McpActorClaims, McpScope } from '@/server/mcp/actor'
import { createMcpServer, type WriteHooks } from '@/server/mcp/server'
import {
  FIXED_EVENT_MESSAGE,
  GOAL_CHECK_IN_SCOPE_MESSAGE,
  GOAL_DONE_EVENT_MESSAGE,
  REOPEN_SCOPE_MESSAGE,
  WRITE_FAILED,
} from '@/server/mcp/write-tools'
import { connectTo, type ToolCallReply } from '../mocks/mcp-connection'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, recordSql, restoreFetch } from './support/race'

const OWNER = '0a000000-0000-4000-8000-00000000000a'
const OTHER = '0b000000-0000-4000-8000-00000000000b'
/** The user whose stored zone the time zone cases change. */
const ZONED = '0c000000-0000-4000-8000-00000000000c'
const EVERY_SCOPE: readonly McpScope[] = ['cybond.read', 'cybond.write', 'cybond.checkins']
const CHECKINS_ONLY: readonly McpScope[] = ['cybond.checkins']
const MS_PER_HOUR = 3_600_000
const HOURS_PER_DAY = 24
const ISO_DATE_LENGTH = 10
const ANSWERS = ['did', 'didnt'] as const
const SKIPPED = 'skipped'
const NOT_FOUND = 'Not found'
const EVENT_NOT_FOUND = 'Event not found'
/** The option every MCP update and delete passes the core (`UNLESS_FIXED` in write-tools.ts). */
const UNLESS_FIXED: WriteOptions = { unlessFixed: true }
// How the statements a race is played in front of begin, as drizzle writes them.
const STATUS_UPDATE = 'update "events"'
/** `updateEventFor`'s one UPDATE: the same table as the status UPDATE. */
const EVENT_UPDATE = STATUS_UPDATE
const ANSWER_UPSERT = 'insert into "check_ins"'
const SERIES_ROW_UPDATE = 'update "event_series"'
const SERIES_ROW_DELETE = 'delete from "event_series"'

type EventRow = typeof events.$inferSelect
type NewEvent = Partial<typeof events.$inferInsert>
type SeriesRow = typeof eventSeries.$inferSelect
type NewSeries = Partial<typeof eventSeries.$inferInsert>

const ALLOW_WRITES: WriteHooks = {
  beforeWrite: async () => 'allow',
  afterWrite: async () => undefined,
}

function actor(scopes: readonly McpScope[] = EVERY_SCOPE, userId: string = OWNER): McpActorClaims {
  return {
    userId,
    grantId: 'pg-grant',
    clientName: 'pg-client',
    scopes,
    timeZone: 'UTC',
    planActive: true,
  }
}

/** One `tools/call` through the real server: scope check, schema, core, SQL. */
async function call(
  name: string,
  args: Record<string, unknown>,
  as: McpActorClaims = actor(),
): Promise<ToolCallReply> {
  const connection = await connectTo(createMcpServer(as, { writeHooks: ALLOW_WRITES }))
  const reply = await connection.request('tools/call', { name, arguments: args })
  expect(reply.error).toBeUndefined()
  return reply.result as ToolCallReply
}

function expectRefused(reply: ToolCallReply, message: string): void {
  expect(reply.isError).toBe(true)
  expect(reply.content?.[0]?.text).toBe(message)
}

function expectSaved(reply: ToolCallReply): void {
  expect(reply.content?.[0]?.text).toBeDefined()
  expect(reply.isError).not.toBe(true)
}

function hoursFromNow(hours: number): Date {
  return new Date(Date.now() + hours * MS_PER_HOUR)
}

function daysAgo(days: number): Date {
  return hoursFromNow(-days * HOURS_PER_DAY)
}

/** The UTC date `days` days back (the actor's zone is UTC), as `rate_day` takes it. */
function dateDaysAgo(days: number): string {
  return daysAgo(days).toISOString().slice(0, ISO_DATE_LENGTH)
}

afterEach(() => {
  restoreFetch()
})

/** An event that ended an hour ago: inside the check-in window. */
async function seedEvent(values: NewEvent = {}, userId: string = OWNER): Promise<EventRow> {
  const [row] = await db
    .insert(events)
    .values({
      userId,
      title: 'Seeded',
      startAt: hoursFromNow(-2),
      endAt: hoursFromNow(-1),
      ...values,
    })
    .returning()
  return row!
}

async function eventRow(id: string): Promise<EventRow | undefined> {
  const [row] = await db.select().from(events).where(eq(events.id, id))
  return row
}

async function changeEvent(id: string, values: NewEvent): Promise<void> {
  await db.update(events).set(values).where(eq(events.id, id))
}

/** A goal as the app links a done event: a milestone, which has a target date. */
async function seedGoal(doneEventId: string, userId: string = OWNER): Promise<string> {
  const [row] = await db
    .insert(goals)
    .values({
      userId,
      title: 'Seeded goal',
      kind: 'milestone',
      startedOn: '2026-01-01',
      targetDate: '2027-01-01',
      doneEventId,
    })
    .returning({ id: goals.id })
  return row!.id
}

async function doneEventOf(goalId: string): Promise<string | null | undefined> {
  const [row] = await db
    .select({ doneEventId: goals.doneEventId })
    .from(goals)
    .where(eq(goals.id, goalId))
  return row?.doneEventId
}

async function seedCheckIn(
  event: EventRow,
  status: 'done' | typeof SKIPPED,
  routeId: string | null = null,
): Promise<void> {
  const results: CheckInResults = [{ itemId: WHOLE_EVENT_ITEM_ID, status, note: 'kept note' }]
  await db.insert(checkIns).values({
    userId: event.userId,
    eventId: event.id,
    routeId,
    occurredAt: event.startAt!,
    results,
  })
}

/** The saved answers of an event, as `[status, note]` pairs. */
type SavedAnswer = [status: string | undefined, note: string | undefined]

async function answersOf(eventId: string): Promise<SavedAnswer[]> {
  const rows = await db
    .select({ results: checkIns.results })
    .from(checkIns)
    .where(eq(checkIns.eventId, eventId))
  return rows.map((row) => {
    const [first] = row.results
    return [first?.status, first?.note] satisfies SavedAnswer
  })
}

async function ratingsOf(userId: string, date: string): Promise<number[]> {
  const rows = await db
    .select({ rating: dayRatings.rating })
    .from(dayRatings)
    .where(and(eq(dayRatings.userId, userId), eq(dayRatings.date, date)))
  return rows.map((row) => row.rating)
}

async function seedSeries(values: NewSeries = {}, userId: string = OWNER): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId,
      title: 'Seeded series',
      freq: 'weekly',
      startMinutes: 600,
      durationMin: 60,
      ...values,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

async function seriesRowOf(id: string): Promise<SeriesRow | undefined> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  return row
}

async function fixSeries(id: string): Promise<void> {
  await db.update(eventSeries).set({ fixed: true }).where(eq(eventSeries.id, id))
}

async function seriesExists(id: string): Promise<boolean> {
  const rows = await db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(eq(eventSeries.id, id))
  return rows.length === 1
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-owner@example.test', name: 'Owner', username: 'pg_owner' },
    { id: OTHER, email: 'pg-other@example.test', name: 'Other', username: 'pg_other' },
    { id: ZONED, email: 'pg-zoned@example.test', name: 'Zoned', username: 'pg_zoned' },
  ])
})

describe('create_event and update_event', () => {
  it('create_event stores the event for the actor, never fixed', async () => {
    const reply = await call('create_event', {
      title: 'Dentist',
      startAt: '2027-03-01T10:00:00Z',
      endAt: '2027-03-01T11:00:00Z',
      location: 'Clinic',
    })

    expectSaved(reply)
    const { id } = reply.structuredContent!.event as { id: string }
    expect(await eventRow(id)).toMatchObject({
      userId: OWNER,
      title: 'Dentist',
      startAt: new Date('2027-03-01T10:00:00Z'),
      endAt: new Date('2027-03-01T11:00:00Z'),
      location: 'Clinic',
      description: null,
      fixed: false,
      status: 'pending',
      seriesId: null,
    })
  })

  it('update_event changes the keys sent and leaves the others', async () => {
    const event = await seedEvent({ location: 'Home', description: 'Bring notes' })

    expectSaved(
      await call('update_event', {
        id: event.id,
        scope: 'this',
        title: 'Renamed',
        startAt: '2027-04-01T09:00:00Z',
        endAt: '2027-04-01T09:30:00Z',
      }),
    )

    expect(await eventRow(event.id)).toMatchObject({
      title: 'Renamed',
      startAt: new Date('2027-04-01T09:00:00Z'),
      endAt: new Date('2027-04-01T09:30:00Z'),
      location: 'Home',
      description: 'Bring notes',
    })
  })

  it('update_event: null clears location and description', async () => {
    const event = await seedEvent({ location: 'Home', description: 'Bring notes' })

    expectSaved(
      await call('update_event', {
        id: event.id,
        scope: 'this',
        location: null,
        description: null,
      }),
    )

    expect(await eventRow(event.id)).toMatchObject({
      title: 'Seeded',
      location: null,
      description: null,
      startAt: event.startAt,
      endAt: event.endAt,
    })
  })

  // The MCP tools refuse a year before 2000 in their own input; the core is what
  // the calendar's actions call, and its schema alone keeps year 0000 (which
  // Postgres has no row for) from reaching the write as a failed statement.
  it('the core stores year 0001, the first year Postgres holds', async () => {
    const result = await createEventFor(OWNER, {
      title: 'Ancient',
      startAt: '0001-01-01T10:00:00Z',
      endAt: '0001-01-01T11:00:00Z',
    })

    expect(result).toHaveProperty('data')
    const { id } = (result as { data: Pick<EventRow, 'id'> }).data
    // Read as text: neon-http returns the value as text and drizzle maps it with `new Date(text)`,
    // whose legacy parser reads years 0000-0049 as 20xx and 0050-0099 as 19xx.
    const stored = await db.execute(
      sql`select to_char(start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI') as at from events where id = ${id}`,
    )
    expect(stored.rows).toEqual([{ at: '0001-01-01T10:00' }])
  })

  it('the core refuses year 0000 as input and stores nothing', async () => {
    const before = await db.select().from(events).where(eq(events.userId, OWNER))

    const result = await createEventFor(OWNER, {
      title: 'Never',
      startAt: '0000-01-01T10:00:00Z',
      endAt: '0000-01-01T11:00:00Z',
    })

    expect(result).toMatchObject({ error: { fieldErrors: { startAt: expect.any(Array) } } })
    expect(await db.select().from(events).where(eq(events.userId, OWNER))).toEqual(before)
  })

  it.each(['startAt', 'endAt'])(
    'the core refuses year 0000 for %s on an update as input, and the row is unchanged',
    async (key) => {
      const event = await seedEvent()

      const result = await updateEventFor(OWNER, { id: event.id, [key]: '0000-01-01T10:00:00Z' })

      expect(result).toMatchObject({ error: { fieldErrors: { [key]: expect.any(Array) } } })
      expect(await eventRow(event.id)).toEqual(event)
    },
  )

  it.each(['title', 'startAt', 'endAt'])(
    'update_event: null for %s is refused and the row is unchanged',
    async (key) => {
      const event = await seedEvent({ location: 'Home' })

      const reply = await call('update_event', { id: event.id, scope: 'this', [key]: null })

      expect(reply.isError).toBe(true)
      expect(await eventRow(event.id)).toEqual(event)
    },
  )
})

describe('a fixed event', () => {
  it('update_event and delete_event are refused and the row is unchanged', async () => {
    const event = await seedEvent({ fixed: true, location: 'Home' })

    expectRefused(
      await call('update_event', { id: event.id, scope: 'this', title: 'Changed' }),
      FIXED_EVENT_MESSAGE,
    )
    expectRefused(
      await call('update_event', { id: event.id, scope: 'this', location: null }),
      FIXED_EVENT_MESSAGE,
    )
    expectRefused(await call('delete_event', { id: event.id, scope: 'this' }), FIXED_EVENT_MESSAGE)

    expect(await eventRow(event.id)).toEqual(event)
  })

  it('a series delete with a fixed occurrence is refused: series and occurrences stay', async () => {
    const seriesId = await seedSeries()
    const upcoming = { startAt: hoursFromNow(24), endAt: hoursFromNow(25), seriesId }
    const named = await seedEvent(upcoming)
    const second = await seedEvent({ ...upcoming, startAt: hoursFromNow(48) })
    const fixed = await seedEvent({ seriesId, fixed: true, status: 'completed' })

    expectRefused(
      await call('delete_event', { id: named.id, scope: 'series' }),
      FIXED_EVENT_MESSAGE,
    )
    expectRefused(
      await call('update_event', { id: named.id, scope: 'series', title: 'Changed' }),
      FIXED_EVENT_MESSAGE,
    )

    expect(await seriesExists(seriesId)).toBe(true)
    expect(await eventRow(named.id)).toEqual(named)
    expect(await eventRow(second.id)).toEqual(second)
    expect(await eventRow(fixed.id)).toEqual(fixed)
  })

  it('a series delete with no fixed row removes the series and its upcoming occurrences', async () => {
    const seriesId = await seedSeries()
    const named = await seedEvent({ startAt: hoursFromNow(24), endAt: hoursFromNow(25), seriesId })
    const past = await seedEvent({ seriesId, status: 'completed' })

    expectSaved(await call('delete_event', { id: named.id, scope: 'series' }))

    expect(await seriesExists(seriesId)).toBe(false)
    expect(await eventRow(named.id)).toBeUndefined()
    // A past, completed occurrence stays on the calendar, out of the series.
    expect(await eventRow(past.id)).toMatchObject({ seriesId: null, status: 'completed' })
  })

  it('a series delete removes only the series’ upcoming pending occurrences', async () => {
    const seriesId = await seedSeries()
    const otherSeriesId = await seedSeries()
    const upcoming = { startAt: hoursFromNow(24), endAt: hoursFromNow(25) }
    const named = await seedEvent({ ...upcoming, seriesId })
    const later = await seedEvent({ startAt: hoursFromNow(48), endAt: hoursFromNow(49), seriesId })
    const pastPending = await seedEvent({ seriesId })
    const futureCompleted = await seedEvent({ ...upcoming, seriesId, status: 'completed' })
    const oneOff = await seedEvent(upcoming)
    const ofOtherSeries = await seedEvent({ ...upcoming, seriesId: otherSeriesId })
    const theirs = await seedEvent({ ...upcoming, seriesId }, OTHER)

    expectSaved(await call('delete_event', { id: named.id, scope: 'series' }))

    expect(await seriesExists(seriesId)).toBe(false)
    expect(await eventRow(named.id)).toBeUndefined()
    expect(await eventRow(later.id)).toBeUndefined()
    // Not the series' upcoming pending: each leaves the series row, none is deleted.
    expect(await eventRow(pastPending.id)).toEqual({ ...pastPending, seriesId: null })
    expect(await eventRow(futureCompleted.id)).toEqual({ ...futureCompleted, seriesId: null })
    // Not the series' at all.
    expect(await eventRow(oneOff.id)).toEqual(oneOff)
    expect(await eventRow(ofOtherSeries.id)).toEqual(ofOtherSeries)
    expect(await seriesExists(otherSeriesId)).toBe(true)
    expect(await eventRow(theirs.id)).toMatchObject({ userId: OTHER, title: 'Seeded' })
  })

  it('log_check_in did on a fixed event is allowed and sets only the status', async () => {
    const event = await seedEvent({ fixed: true, location: 'Home' })

    expectSaved(await call('log_check_in', { eventId: event.id, answer: 'did', note: 'Went' }))

    expect(await eventRow(event.id)).toEqual({
      ...event,
      status: 'completed',
      updatedAt: expect.any(Date),
    })
    expect(await answersOf(event.id)).toEqual([['done', 'Went']])
  })
})

describe('delete_event', () => {
  it('deletes the event and keeps its check-in, with the event emptied', async () => {
    const event = await seedEvent()
    await seedCheckIn(event, 'done')
    // Found by its own id: rows of earlier cases stay, and with the clock held still
    // two seeded events share one instant, so `occurredAt` alone names several.
    const [saved] = await db.select().from(checkIns).where(eq(checkIns.eventId, event.id))

    expectSaved(await call('delete_event', { id: event.id, scope: 'this' }))

    expect(await eventRow(event.id)).toBeUndefined()
    const kept = await db.select().from(checkIns).where(eq(checkIns.id, saved!.id))
    expect(kept).toHaveLength(1)
    expect(kept[0]).toMatchObject({ userId: OWNER, eventId: null, occurredAt: event.startAt })
  })

  it('an active goal’s done event is refused: event and goal intact; allowed once the goal lets go', async () => {
    const event = await seedEvent()
    const goalId = await seedGoal(event.id)

    expectRefused(
      await call('delete_event', { id: event.id, scope: 'this' }),
      GOAL_DONE_EVENT_MESSAGE,
    )
    expect(await eventRow(event.id)).toEqual(event)
    expect(await doneEventOf(goalId)).toBe(event.id)

    await db.update(goals).set({ doneEventId: null }).where(eq(goals.id, goalId))
    expectSaved(await call('delete_event', { id: event.id, scope: 'this' }))
    expect(await eventRow(event.id)).toBeUndefined()
    expect(await doneEventOf(goalId)).toBeNull()
  })

  it('an archived goal’s done event is deleted, and the goal stays archived (#279)', async () => {
    const event = await seedEvent()
    const goalId = await seedGoal(event.id)
    await db.update(goals).set({ archivedAt: new Date() }).where(eq(goals.id, goalId))

    expectSaved(await call('delete_event', { id: event.id, scope: 'this' }))

    expect(await eventRow(event.id)).toBeUndefined()
    // The foreign key empties the column; the goal itself stays, still archived.
    expect(await doneEventOf(goalId)).toBeNull()
    const [goal] = await db
      .select({ archivedAt: goals.archivedAt })
      .from(goals)
      .where(eq(goals.id, goalId))
    expect(goal?.archivedAt).toBeInstanceOf(Date)
  })

  it('a goal of another user naming the event does not block the delete', async () => {
    const event = await seedEvent()
    const theirGoal = await seedGoal(event.id, OTHER)

    expectSaved(await call('delete_event', { id: event.id, scope: 'this' }))

    expect(await eventRow(event.id)).toBeUndefined()
    // The foreign key empties the column; the other user's goal itself stays.
    expect(await doneEventOf(theirGoal)).toBeNull()
  })
})

describe('log_check_in', () => {
  it('did completes the event and saves the answer; didnt then needs no more than a pending event', async () => {
    const event = await seedEvent()

    expectSaved(await call('log_check_in', { eventId: event.id, answer: 'did', note: 'Ran' }))
    expect(await eventRow(event.id)).toMatchObject({ status: 'completed', title: 'Seeded' })
    expect(await answersOf(event.id)).toEqual([['done', 'Ran']])

    const pending = await seedEvent()
    expectSaved(await call('log_check_in', { eventId: pending.id, answer: 'didnt' }))
    expect(await eventRow(pending.id)).toMatchObject({ status: 'pending' })
    expect((await answersOf(pending.id)).map(([status]) => status)).toEqual([SKIPPED])
  })

  it('checkins alone: a didnt saved again replaces the saved didnt (the upsert’s own WHERE)', async () => {
    const event = await seedEvent()
    const as = actor(CHECKINS_ONLY)

    expectSaved(await call('log_check_in', { eventId: event.id, answer: 'didnt', note: 'a' }, as))
    expectSaved(await call('log_check_in', { eventId: event.id, answer: 'didnt', note: 'b' }, as))
    expect(await answersOf(event.id)).toEqual([[SKIPPED, 'b']])

    // And a did over a saved didnt goes up, which any check-in grant may do.
    expectSaved(await call('log_check_in', { eventId: event.id, answer: 'did', note: 'c' }, as))
    expect(await answersOf(event.id)).toEqual([['done', 'c']])
    expect(await eventRow(event.id)).toMatchObject({ status: 'completed' })
  })

  it('checkins alone: completed to didnt is refused, status and saved answer unchanged', async () => {
    const event = await seedEvent({ status: 'completed' })
    await seedCheckIn(event, 'done')

    expectRefused(
      await call('log_check_in', { eventId: event.id, answer: 'didnt' }, actor(CHECKINS_ONLY)),
      REOPEN_SCOPE_MESSAGE,
    )

    expect(await eventRow(event.id)).toEqual(event)
    expect(await answersOf(event.id)).toEqual([['done', 'kept note']])
  })

  it('checkins alone: a saved did under a pending status is not replaced', async () => {
    const event = await seedEvent({ status: 'pending' })
    await seedCheckIn(event, 'done')

    expectRefused(
      await call('log_check_in', { eventId: event.id, answer: 'didnt' }, actor(CHECKINS_ONLY)),
      REOPEN_SCOPE_MESSAGE,
    )

    expect(await eventRow(event.id)).toEqual(event)
    expect(await answersOf(event.id)).toEqual([['done', 'kept note']])
  })

  it.each([
    ['checkins alone', CHECKINS_ONLY],
    ['every scope', EVERY_SCOPE],
  ])('%s: an event with a session check-in is refused', async (_what, scopes) => {
    const event = await seedEvent({ status: 'completed' })
    await seedCheckIn(event, 'done', 'main')

    expectRefused(
      await call('log_check_in', { eventId: event.id, answer: 'did' }, actor(scopes)),
      SESSION_CHECK_IN_ERROR,
    )

    expect(await eventRow(event.id)).toEqual(event)
    expect(await answersOf(event.id)).toEqual([['done', 'kept note']])
  })

  it('with cybond.write the downgrade is saved: pending, and the did replaced', async () => {
    const event = await seedEvent({ status: 'completed' })
    await seedCheckIn(event, 'done')

    expectSaved(await call('log_check_in', { eventId: event.id, answer: 'didnt', note: 'No' }))

    expect(await eventRow(event.id)).toMatchObject({ status: 'pending', title: 'Seeded' })
    expect(await answersOf(event.id)).toEqual([[SKIPPED, 'No']])
  })
})

describe('log_check_in on a goal’s done event', () => {
  it.each(['did', 'didnt'])(
    'checkins alone: a %s is refused, and the status, the goal and the answers are unchanged',
    async (answer) => {
      const event = await seedEvent()
      const goalId = await seedGoal(event.id)

      expectRefused(
        await call('log_check_in', { eventId: event.id, answer }, actor(CHECKINS_ONLY)),
        GOAL_CHECK_IN_SCOPE_MESSAGE,
      )

      expect(await eventRow(event.id)).toEqual(event)
      expect(await answersOf(event.id)).toEqual([])
      expect(await doneEventOf(goalId)).toBe(event.id)
    },
  )

  it('checkins alone: another user’s goal naming the event does not refuse it', async () => {
    const event = await seedEvent()
    await seedGoal(event.id, OTHER)

    expectSaved(
      await call('log_check_in', { eventId: event.id, answer: 'did' }, actor(CHECKINS_ONLY)),
    )

    expect(await eventRow(event.id)).toMatchObject({ status: 'completed' })
  })

  it('with cybond.write a did, then a didnt, is saved', async () => {
    const event = await seedEvent()
    const goalId = await seedGoal(event.id)

    expectSaved(await call('log_check_in', { eventId: event.id, answer: 'did' }))
    expect(await eventRow(event.id)).toMatchObject({ status: 'completed' })

    expectSaved(await call('log_check_in', { eventId: event.id, answer: 'didnt' }))
    expect(await eventRow(event.id)).toMatchObject({ status: 'pending' })
    expect((await answersOf(event.id)).map(([status]) => status)).toEqual([SKIPPED])
    expect(await doneEventOf(goalId)).toBe(event.id)
  })
})

describe('another user’s event', () => {
  it('every write refuses it as not found, and their rows are unchanged', async () => {
    const seriesId = await seedSeries({}, OTHER)
    const theirs = await seedEvent({ seriesId, location: 'Theirs' }, OTHER)
    await seedCheckIn(theirs, 'done')
    const id = theirs.id

    const writes: [string, Record<string, unknown>, string][] = [
      ['update_event', { id, scope: 'this', title: 'Taken' }, NOT_FOUND],
      ['update_event', { id, scope: 'this', location: null }, NOT_FOUND],
      ['update_event', { id, scope: 'series', title: 'Taken' }, NOT_FOUND],
      ['delete_event', { id, scope: 'this' }, NOT_FOUND],
      ['delete_event', { id, scope: 'series' }, NOT_FOUND],
      ['log_check_in', { eventId: id, answer: 'did' }, EVENT_NOT_FOUND],
      ['log_check_in', { eventId: id, answer: 'didnt' }, EVENT_NOT_FOUND],
    ]
    for (const [name, args, message] of writes) {
      expectRefused(await call(name, args), message)
    }

    expect(await eventRow(id)).toEqual(theirs)
    expect(await seriesExists(seriesId)).toBe(true)
    expect(await answersOf(id)).toEqual([['done', 'kept note']])
  })
})

describe('log_check_in: the fixed rule, the window and an event with no time', () => {
  it.each([
    ['checkins alone', CHECKINS_ONLY],
    ['every scope', EVERY_SCOPE],
  ])('%s: a didnt on a fixed event that is not tracked is refused', async (_what, scopes) => {
    const event = await seedEvent({ fixed: true })

    expectRefused(
      await call('log_check_in', { eventId: event.id, answer: 'didnt' }, actor(scopes)),
      FIXED_DIDNT_ERROR,
    )

    expect(await eventRow(event.id)).toEqual(event)
    expect(await answersOf(event.id)).toEqual([])
  })

  it('a didnt on a fixed event that is tracked is saved', async () => {
    const event = await seedEvent({ fixed: true, tracked: true, status: 'completed' })

    expectSaved(await call('log_check_in', { eventId: event.id, answer: 'didnt', note: 'No' }))

    expect(await eventRow(event.id)).toEqual({
      ...event,
      status: 'pending',
      updatedAt: expect.any(Date),
    })
    expect(await answersOf(event.id)).toEqual([[SKIPPED, 'No']])
  })

  it.each<[string, NewEvent]>([
    ['has not started', { startAt: hoursFromNow(1), endAt: hoursFromNow(2) }],
    [
      'ended before the window',
      { startAt: daysAgo(CHECK_IN_WINDOW_DAYS + 2), endAt: daysAgo(CHECK_IN_WINDOW_DAYS + 1) },
    ],
    [
      'has no end and started before the window',
      { startAt: daysAgo(CHECK_IN_WINDOW_DAYS + 1), endAt: null },
    ],
  ])('an event that %s is refused for either answer', async (_what, times) => {
    const event = await seedEvent(times)

    for (const answer of ANSWERS) {
      expectRefused(
        await call('log_check_in', { eventId: event.id, answer }),
        CHECK_IN_WINDOW_ERROR,
      )
    }

    expect(await eventRow(event.id)).toEqual(event)
    expect(await answersOf(event.id)).toEqual([])
  })

  it('an event with no end is read by its start: inside the window it is saved', async () => {
    const event = await seedEvent({ endAt: null })

    expectSaved(await call('log_check_in', { eventId: event.id, answer: 'did' }))

    expect(await eventRow(event.id)).toMatchObject({ status: 'completed', endAt: null })
    expect(await answersOf(event.id)).toEqual([['done', undefined]])
  })

  it('another user’s auto-delete setting does not shorten the person’s window', async () => {
    // OWNER has no calendar_prefs row: without the user_id condition the one
    // row in the table (OTHER's, one day) would be read for them.
    await db.insert(calendarPrefs).values({ userId: OTHER, ttlDays: 1 })
    try {
      const event = await seedEvent({ startAt: daysAgo(5), endAt: daysAgo(5) })

      expectSaved(await call('log_check_in', { eventId: event.id, answer: 'did' }))

      expect(await eventRow(event.id)).toMatchObject({ status: 'completed' })
    } finally {
      await db.delete(calendarPrefs).where(eq(calendarPrefs.userId, OTHER))
    }
  })

  it('the person’s own auto-delete setting shortens the window', async () => {
    await db.insert(calendarPrefs).values({ userId: OTHER, ttlDays: 1 })
    try {
      const old = await seedEvent({ startAt: daysAgo(3), endAt: daysAgo(2) }, OTHER)
      const recent = await seedEvent({}, OTHER)
      const as = actor(EVERY_SCOPE, OTHER)

      expectRefused(
        await call('log_check_in', { eventId: old.id, answer: 'did' }, as),
        CHECK_IN_WINDOW_ERROR,
      )
      expectSaved(await call('log_check_in', { eventId: recent.id, answer: 'did' }, as))

      expect(await eventRow(old.id)).toEqual(old)
      expect(await answersOf(old.id)).toEqual([])
      expect(await eventRow(recent.id)).toMatchObject({ status: 'completed' })
    } finally {
      await db.delete(calendarPrefs).where(eq(calendarPrefs.userId, OTHER))
    }
  })
})

describe('an event with no time', () => {
  it('create_event stores one, update_event renames it and log_check_in refuses it', async () => {
    const created = await call('create_event', { title: 'Someday' })
    expectSaved(created)
    const { id } = created.structuredContent!.event as { id: string }
    expect(await eventRow(id)).toMatchObject({ userId: OWNER, startAt: null, endAt: null })

    expectSaved(await call('update_event', { id, scope: 'this', title: 'One day' }))
    const renamed = await eventRow(id)
    expect(renamed).toMatchObject({ title: 'One day', startAt: null, endAt: null })

    for (const answer of ANSWERS) {
      expectRefused(await call('log_check_in', { eventId: id, answer }), NO_TIME)
    }
    expect(await eventRow(id)).toEqual(renamed)
    expect(await answersOf(id)).toEqual([])
  })
})

describe('rate_day', () => {
  it('stores the rating for the actor alone, and a second call replaces it', async () => {
    const date = dateDaysAgo(1)

    const reply = await call('rate_day', { date, rating: 4 })
    expectSaved(reply)
    expect(reply.structuredContent).toMatchObject({ date, rating: 4 })
    expect(await ratingsOf(OWNER, date)).toEqual([4])

    expectSaved(await call('rate_day', { date, rating: 2 }))
    expect(await ratingsOf(OWNER, date)).toEqual([2])
    expect(await ratingsOf(OTHER, date)).toEqual([])
  })

  it.each([
    ['after today', -2, FUTURE_DATE_ERROR],
    ['before the rating window', RATING_EDIT_DAYS_BACK + 2, STALE_DATE_ERROR],
  ])('a date %s is refused and no rating is stored', async (_what, daysBack, message) => {
    const date = dateDaysAgo(daysBack)

    expectRefused(await call('rate_day', { date, rating: 4 }), message)

    expect(await ratingsOf(OWNER, date)).toEqual([])
  })
})

describe('update_event with scope series', () => {
  it('changes the named event, the upcoming pending occurrences and the series row', async () => {
    const id = await seedSeries({ location: 'Gym' })
    const next = { seriesId: id, location: 'Gym' }
    const named = await seedEvent({ ...next, startAt: hoursFromNow(24), endAt: hoursFromNow(25) })
    const second = await seedEvent({ ...next, startAt: hoursFromNow(48), endAt: hoursFromNow(49) })
    const done = await seedEvent({
      ...next,
      startAt: hoursFromNow(72),
      endAt: hoursFromNow(73),
      status: 'completed',
    })
    const past = await seedEvent(next)

    const reply = await call('update_event', {
      id: named.id,
      scope: 'series',
      title: 'Renamed',
      location: null,
    })

    expectSaved(reply)
    expect(reply.structuredContent).toMatchObject({ updated: 2 })
    for (const row of [named, second]) {
      expect(await eventRow(row.id)).toEqual({
        ...row,
        title: 'Renamed',
        location: null,
        updatedAt: expect.any(Date),
      })
    }
    // Upcoming but completed, and pending but past: neither is in reach.
    expect(await eventRow(done.id)).toEqual(done)
    expect(await eventRow(past.id)).toEqual(past)
    expect(await seriesRowOf(id)).toMatchObject({
      title: 'Renamed',
      location: null,
      fixed: false,
      startMinutes: 600,
      durationMin: 60,
    })
  })

  it('a move shifts every upcoming occurrence, and the series rule, by the same amount', async () => {
    const id = await seedSeries()
    const later = (from: Date, hours: number): Date =>
      new Date(from.getTime() + hours * MS_PER_HOUR)
    // One clock read, so both occurrences are exactly an hour long: the move gives
    // every occurrence the named one's new length, to the millisecond.
    const base = hoursFromNow(24)
    const named = await seedEvent({ seriesId: id, startAt: base, endAt: later(base, 1) })
    const second = await seedEvent({
      seriesId: id,
      startAt: later(base, 24),
      endAt: later(base, 25),
    })
    const past = await seedEvent({ seriesId: id, status: 'completed' })

    // An hour later, and half an hour longer.
    const reply = await call('update_event', {
      id: named.id,
      scope: 'series',
      startAt: later(named.startAt!, 1).toISOString(),
      endAt: later(named.endAt!, 1.5).toISOString(),
    })

    expectSaved(reply)
    expect(reply.structuredContent).toMatchObject({ updated: 2 })
    for (const row of [named, second]) {
      expect(await eventRow(row.id)).toMatchObject({
        title: 'Seeded',
        startAt: later(row.startAt!, 1),
        endAt: later(row.endAt!, 1.5),
      })
    }
    expect(await eventRow(past.id)).toEqual(past)
    expect(await seriesRowOf(id)).toMatchObject({ startMinutes: 660, durationMin: 90 })
  })
})

interface StoredZone {
  readonly stored: string
  /** The zone the answer names. */
  readonly used: string
  /** Which of `ZONE_INSTANTS` start on `ZONE_DAY` read in that zone. */
  readonly onDay: readonly number[]
}

const ZONE_DAY = '2027-08-11'
// Late on the 10th in UTC, early on the 11th, early on the 12th.
const ZONE_INSTANTS = ['2027-08-10T23:00:00Z', '2027-08-11T03:00:00Z', '2027-08-12T02:00:00Z']
const READ_AS_UTC = [1]
const STORED_ZONES: readonly StoredZone[] = [
  { stored: '+02:00', used: '+02:00', onDay: [0, 1] },
  { stored: '-0500', used: '-05:00', onDay: [2] },
  { stored: '-05', used: '-05:00', onDay: [2] },
  { stored: 'Etc/GMT-2', used: 'Etc/GMT-2', onDay: [0, 1] },
  { stored: 'UTC+2', used: 'UTC', onDay: READ_AS_UTC },
  { stored: 'Not/AZone', used: 'UTC', onDay: READ_AS_UTC },
  { stored: '', used: 'UTC', onDay: READ_AS_UTC },
  // A UTC picked in Settings (#362), kept apart from the unset default 'UTC'.
  { stored: 'Etc/UTC', used: 'UTC', onDay: READ_AS_UTC },
]

describe('a stored zone that is a raw offset or no zone (users.timezone)', () => {
  // The time zone actions (#362) store only canonical names: 'UTC' while
  // unset, 'Etc/UTC' for a chosen UTC. Older or hand-written rows may hold
  // anything: Intl reads a raw offset with the ISO sign and refuses the rest,
  // which fall back to UTC; no read crashes, and the value never reaches SQL.
  const ids: string[] = []

  beforeAll(async () => {
    for (const instant of ZONE_INSTANTS) {
      const start = new Date(instant)
      const end = new Date(start.getTime() + MS_PER_HOUR)
      ids.push((await seedEvent({ startAt: start, endAt: end }, ZONED)).id)
    }
  })

  afterEach(async () => {
    await db.update(users).set({ timezone: 'UTC' }).where(eq(users.id, ZONED))
  })

  function idsOf(list: readonly { readonly id: string }[]): string[] {
    return list.map((event) => event.id)
  }

  it.each(STORED_ZONES)(
    'the core reads a stored "$stored" as $used',
    async ({ stored, used, onDay }) => {
      await db.update(users).set({ timezone: stored }).where(eq(users.id, ZONED))
      const sent = recordSql()

      const schedule = await getScheduleFor(ZONED, { from: ZONE_DAY, to: ZONE_DAY })
      const habits = await getHabitsFor(ZONED)

      expect(schedule).toMatchObject({ data: { timeZone: used } })
      expect(habits).toMatchObject({ data: { timeZone: used } })
      const found = 'data' in schedule ? idsOf(schedule.data.events) : []
      expect(found).toEqual(onDay.map((index) => ids[index]))
      expect(sent.length).toBeGreaterThan(0)
      for (const statement of sent) expect(statement.toLowerCase()).not.toContain('time zone')
    },
  )

  it.each(STORED_ZONES)(
    'the tools read an actor zone "$stored" as $used',
    async ({ stored, used, onDay }) => {
      const as = { ...actor(EVERY_SCOPE, ZONED), timeZone: stored }

      const schedule = await call('get_schedule', { from: ZONE_DAY, to: ZONE_DAY }, as)
      const habits = await call('get_habits', {}, as)
      const rated = await call('rate_day', { date: dateDaysAgo(1), rating: 3 }, as)

      expect(schedule.structuredContent).toMatchObject({ timeZone: used })
      const events = schedule.structuredContent!.events as { id: string }[]
      expect(idsOf(events)).toEqual(onDay.map((index) => ids[index]))
      expect(habits.structuredContent).toMatchObject({ timeZone: used })
      expect(rated.structuredContent).toMatchObject({ timeZone: used })
    },
  )
})

describe('a series zone (event_series.time_zone, #299)', () => {
  // The series schema stores the zone spelling `resolveTimeZone` returns, in
  // its current IANA name, and refuses a raw offset: the scope series move
  // hands the stored zone to AT TIME ZONE, where Postgres reads a bare offset
  // with the POSIX sign (west of UTC positive) or refuses it.
  const HOURS_AHEAD = 48
  // Asia/Kolkata keeps no daylight saving, so a move never crosses a clock change.
  const KOLKATA_UTC_HOUR = 4
  const KOLKATA_UTC_MINUTE = 30

  function seriesInput(timeZone: string): Record<string, unknown> {
    const anchor = new Date(`${dateDaysAgo(-HOURS_AHEAD / HOURS_PER_DAY)}T00:00:00Z`)
    return {
      title: 'Zoned series',
      freq: 'daily',
      startMinutes: 600,
      durationMin: 60,
      timeZone,
      anchorStartAt: anchor,
      until: new Date(anchor.getTime() + 2 * HOURS_PER_DAY * MS_PER_HOUR),
    }
  }

  async function occurrencesOf(seriesId: string): Promise<EventRow[]> {
    return db.select().from(events).where(eq(events.seriesId, seriesId)).orderBy(events.startAt)
  }

  async function postgresWallClock(instant: string, zone: string): Promise<string> {
    const result = await db.execute<{ wall: string }>(
      sql`select (${instant}::timestamptz at time zone ${zone})::text as wall`,
    )
    return result.rows[0]!.wall
  }

  it('Postgres reads "+02:00" as two hours behind UTC, where Intl reads it as ahead', async () => {
    expect(await postgresWallClock('2027-08-11T12:00:00Z', '+02:00')).toBe('2027-08-11 10:00:00')
    expect(await postgresWallClock('2027-08-11T12:00:00Z', 'Etc/GMT-2')).toBe('2027-08-11 14:00:00')
  })

  it('Postgres refuses "-0500" as a zone', async () => {
    await expect(postgresWallClock('2027-08-11T12:00:00Z', '-0500')).rejects.toThrow()
  })

  it.each(['-0500', '+02:00', '+0200', '-05:00'])(
    'the schema refuses "%s": no series and no occurrence is written',
    async (timeZone) => {
      const seriesBefore = await db.select().from(eventSeries).where(eq(eventSeries.userId, ZONED))
      const eventsBefore = await db.select().from(events).where(eq(events.userId, ZONED))

      const result = await createSeriesFor(ZONED, seriesInput(timeZone))

      expect(result).toHaveProperty('error')
      expect(JSON.stringify(result)).toContain('Invalid IANA time zone')
      expect(await db.select().from(eventSeries).where(eq(eventSeries.userId, ZONED))).toEqual(
        seriesBefore,
      )
      expect(await db.select().from(events).where(eq(events.userId, ZONED))).toEqual(eventsBefore)
    },
  )

  it('"Asia/Calcutta": stored as Asia/Kolkata, and a move shifts each upcoming one by its amount', async () => {
    const created = await createSeriesFor(ZONED, seriesInput('Asia/Calcutta'))
    expect(created).toMatchObject({ data: { timeZone: 'Asia/Kolkata' } })
    const id = 'data' in created ? created.data.id : ''
    const before = await occurrencesOf(id)
    expect(before.length).toBeGreaterThan(1)
    for (const row of before) {
      expect(row.startAt!.getUTCHours()).toBe(KOLKATA_UTC_HOUR)
      expect(row.startAt!.getUTCMinutes()).toBe(KOLKATA_UTC_MINUTE)
    }
    const [named] = before
    const later = (from: Date): Date => new Date(from.getTime() + MS_PER_HOUR)

    const reply = await call(
      'update_event',
      {
        id: named!.id,
        scope: 'series',
        startAt: later(named!.startAt!).toISOString(),
        endAt: later(named!.endAt!).toISOString(),
      },
      actor(EVERY_SCOPE, ZONED),
    )

    expectSaved(reply)
    const after = await occurrencesOf(id)
    expect(after.map((row) => row.startAt)).toEqual(before.map((row) => later(row.startAt!)))
    expect(await seriesRowOf(id)).toMatchObject({ timeZone: 'Asia/Kolkata', startMinutes: 660 })
  })

  it('Postgres knows every zone the schema can store', async () => {
    const listed = [...Intl.supportedValuesOf('timeZone'), 'UTC', 'Etc/GMT+5', 'EST5EDT']
    const stored = new Set(listed.map((zone) => canonicalSeriesTimeZone(zone)))
    expect(stored.has(null)).toBe(false)

    const known = await db.execute<{ name: string }>(sql`select name from pg_timezone_names`)
    const names = new Set(known.rows.map((row) => row.name))
    const unknown = [...stored].filter((zone) => !names.has(zone!))

    expect(unknown).toEqual([])
  })
})

// Everything above goes through the tools, where a read answers most refusals
// before the write is tried. Below, the write statement itself is the one
// that refuses: the core is called with the tools' own option where it reads
// nothing first, and elsewhere the row is changed between the reads and the
// write (`justBefore`), as the app could change it.

interface FixedSeriesShape {
  readonly what: string
  readonly series: NewSeries
  readonly upcoming: NewEvent
  readonly past: NewEvent
}

const FIXED_SERIES: readonly FixedSeriesShape[] = [
  {
    what: 'a past, completed occurrence is fixed',
    series: {},
    upcoming: {},
    past: { fixed: true, status: 'completed' },
  },
  {
    what: 'the series row is fixed',
    series: { fixed: true },
    upcoming: {},
    past: { status: 'completed' },
  },
  {
    what: 'the upcoming occurrence is fixed',
    series: {},
    upcoming: { fixed: true },
    past: { status: 'completed' },
  },
]

describe('the fixed rule in the write’s own WHERE (the core, called with the tools’ option)', () => {
  // No read stands in front of these statements: the core's own guard refuses
  // only a time change on a fixed row, and its deletes read nothing first.
  it('updateEventFor refuses a fixed event’s new title and its cleared location', async () => {
    const event = await seedEvent({ fixed: true, location: 'Home' })
    const refused = { error: FIXED_EVENT_ERROR }

    expect(await updateEventFor(OWNER, { id: event.id, title: 'Changed' }, UNLESS_FIXED)).toEqual(
      refused,
    )
    expect(await updateEventFor(OWNER, { id: event.id, location: null }, UNLESS_FIXED)).toEqual(
      refused,
    )

    expect(await eventRow(event.id)).toEqual(event)
  })

  it('deleteEventFor refuses a fixed event', async () => {
    const event = await seedEvent({ fixed: true })

    expect(await deleteEventFor(OWNER, { id: event.id }, UNLESS_FIXED)).toEqual({
      error: FIXED_EVENT_ERROR,
    })

    expect(await eventRow(event.id)).toEqual(event)
  })

  it.each(FIXED_SERIES)(
    'deleteSeriesFor (deleteFuture) deletes nothing when $what',
    async ({ series, upcoming, past }) => {
      const id = await seedSeries(series)
      const next = { seriesId: id, startAt: hoursFromNow(24), endAt: hoursFromNow(25) }
      const named = await seedEvent({ ...next, ...upcoming })
      const second = await seedEvent({
        ...next,
        startAt: hoursFromNow(48),
        endAt: hoursFromNow(49),
      })
      const earlier = await seedEvent({ seriesId: id, ...past })
      const before = await seriesRowOf(id)

      expect(await deleteSeriesFor(OWNER, { id, mode: 'deleteFuture' }, UNLESS_FIXED)).toEqual({
        error: SERIES_FIXED,
      })

      expect(await seriesRowOf(id)).toEqual(before)
      expect(await eventRow(named.id)).toEqual(named)
      expect(await eventRow(second.id)).toEqual(second)
      expect(await eventRow(earlier.id)).toEqual(earlier)
    },
  )

  it.each(FIXED_SERIES)(
    'updateSeriesOccurrencesFor changes nothing when $what',
    async ({ series, upcoming, past }) => {
      const id = await seedSeries(series)
      const next = { seriesId: id, startAt: hoursFromNow(24), endAt: hoursFromNow(25) }
      const named = await seedEvent({ ...next, ...upcoming })
      const second = await seedEvent({
        ...next,
        startAt: hoursFromNow(48),
        endAt: hoursFromNow(49),
      })
      const earlier = await seedEvent({ seriesId: id, ...past })
      const before = await seriesRowOf(id)

      expect(
        await updateSeriesOccurrencesFor(
          OWNER,
          { eventId: named.id, fields: { title: 'Changed', location: null } },
          UNLESS_FIXED,
        ),
      ).toEqual({ error: FIXED_EVENT_ERROR })

      expect(await seriesRowOf(id)).toEqual(before)
      expect(await eventRow(named.id)).toEqual(named)
      expect(await eventRow(second.id)).toEqual(second)
      expect(await eventRow(earlier.id)).toEqual(earlier)
    },
  )
})

describe('a series row fixed before the statements of a series write', () => {
  // update_event's two UPDATEs go in one batch, the series row's first (#446):
  // the row fixed since the reads stops both, and nothing is written.
  it('update_event: neither UPDATE writes once the series row is fixed since the reads', async () => {
    const id = await seedSeries()
    const named = await seedEvent({
      seriesId: id,
      startAt: hoursFromNow(24),
      endAt: hoursFromNow(25),
    })
    let fixed: SeriesRow | undefined
    const raced = justBefore(SERIES_ROW_UPDATE, async () => {
      await fixSeries(id)
      fixed = await seriesRowOf(id)
    })

    const reply = await call('update_event', { id: named.id, scope: 'series', title: 'Changed' })

    expect(raced()).toBe(true)
    expectRefused(reply, FIXED_EVENT_MESSAGE)
    expect(fixed).toMatchObject({ title: 'Seeded series', fixed: true })
    expect(await seriesRowOf(id)).toEqual(fixed)
    expect(await eventRow(named.id)).toEqual(named)
  })

  // The delete's two DELETEs go in one batch (#447): the series row is fixed
  // after the reads and before the batch, and both statements keep their rows.
  it('delete_event: the batch’s DELETEs keep the series row fixed just before it', async () => {
    const id = await seedSeries()
    const named = await seedEvent({
      seriesId: id,
      startAt: hoursFromNow(24),
      endAt: hoursFromNow(25),
    })
    let fixed: SeriesRow | undefined
    const raced = justBefore(SERIES_ROW_DELETE, async () => {
      await fixSeries(id)
      fixed = await seriesRowOf(id)
    })

    const reply = await call('delete_event', { id: named.id, scope: 'series' })

    expect(raced()).toBe(true)
    expectRefused(reply, FIXED_EVENT_MESSAGE)
    expect(fixed).toMatchObject({ fixed: true })
    expect(await seriesRowOf(id)).toEqual(fixed)
    expect(await eventRow(named.id)).toEqual(named)
  })
})

describe('an occurrence fixed before the statements of a series write', () => {
  // A past occurrence, which the occurrences' statement never reaches as a
  // target: the no-fixed-occurrence condition of each statement sees it.
  async function seriesWithPast(): Promise<{ id: string; named: EventRow; past: EventRow }> {
    const id = await seedSeries()
    const named = await seedEvent({
      seriesId: id,
      startAt: hoursFromNow(24),
      endAt: hoursFromNow(25),
    })
    const past = await seedEvent({ seriesId: id, status: 'completed' })
    return { id, named, past }
  }

  it('update_event: neither UPDATE writes once an occurrence is fixed since the reads', async () => {
    const { id, named, past } = await seriesWithPast()
    const before = await seriesRowOf(id)
    const raced = justBefore(SERIES_ROW_UPDATE, () => changeEvent(past.id, { fixed: true }))

    const reply = await call('update_event', { id: named.id, scope: 'series', title: 'Changed' })

    expect(raced()).toBe(true)
    expectRefused(reply, FIXED_EVENT_MESSAGE)
    expect(await seriesRowOf(id)).toEqual(before)
    expect(await eventRow(past.id)).toMatchObject({ title: 'Seeded', fixed: true })
    expect(await eventRow(named.id)).toEqual(named)
  })

  // The delete's batch (#447): the occurrence is fixed just before it, and
  // both of its statements keep their rows.
  it('delete_event: the batch’s DELETEs keep every row once an occurrence is fixed', async () => {
    const { id, named, past } = await seriesWithPast()
    const before = await seriesRowOf(id)
    const raced = justBefore(SERIES_ROW_DELETE, () => changeEvent(past.id, { fixed: true }))

    const reply = await call('delete_event', { id: named.id, scope: 'series' })

    expect(raced()).toBe(true)
    expectRefused(reply, FIXED_EVENT_MESSAGE)
    expect(await seriesRowOf(id)).toEqual(before)
    expect(await eventRow(past.id)).toMatchObject({ seriesId: id, fixed: true })
    expect(await eventRow(named.id)).toEqual(named)
  })
})

interface RacedCheckIn {
  readonly what: string
  readonly seed: NewEvent
  readonly scopes: readonly McpScope[]
  readonly answer: 'did' | 'didnt'
  /** What the app does to the event after the core's reads and before its status UPDATE. */
  readonly change: (event: EventRow) => Promise<void>
  /** The answers saved for the event afterwards: only what `change` itself saved. */
  readonly answers: readonly SavedAnswer[]
}

const RACED_CHECK_INS: readonly RacedCheckIn[] = [
  {
    what: 'completed, a didnt without cybond.write (status <> completed)',
    seed: {},
    scopes: CHECKINS_ONLY,
    answer: 'didnt',
    change: (event) => changeEvent(event.id, { status: 'completed' }),
    answers: [],
  },
  {
    what: 'fixed, a didnt (fixed = false OR tracked = true)',
    seed: { status: 'completed' },
    scopes: EVERY_SCOPE,
    answer: 'didnt',
    change: (event) => changeEvent(event.id, { fixed: true }),
    answers: [],
  },
  {
    what: 'moved to a time that has not started (the window)',
    seed: {},
    scopes: CHECKINS_ONLY,
    answer: 'did',
    change: (event) =>
      changeEvent(event.id, { startAt: hoursFromNow(24), endAt: hoursFromNow(25) }),
    answers: [],
  },
  {
    what: 'moved to before the window (the window)',
    seed: {},
    scopes: EVERY_SCOPE,
    answer: 'did',
    change: (event) =>
      changeEvent(event.id, {
        startAt: daysAgo(CHECK_IN_WINDOW_DAYS + 2),
        endAt: daysAgo(CHECK_IN_WINDOW_DAYS + 1),
      }),
    answers: [],
  },
  {
    what: 'with no end, moved to start before the window (the window)',
    seed: { endAt: null },
    scopes: EVERY_SCOPE,
    answer: 'did',
    change: (event) => changeEvent(event.id, { startAt: daysAgo(CHECK_IN_WINDOW_DAYS + 1) }),
    answers: [],
  },
  {
    what: 'checked in on its session page (no session check-in)',
    seed: {},
    scopes: CHECKINS_ONLY,
    answer: 'did',
    change: (event) => seedCheckIn(event, 'done', 'main'),
    answers: [['done', 'kept note']],
  },
  {
    what: 'named by another user’s goal and moved out of the window (the reason read’s owner)',
    seed: {},
    scopes: CHECKINS_ONLY,
    answer: 'did',
    change: async (event) => {
      await seedGoal(event.id, OTHER)
      await changeEvent(event.id, { startAt: hoursFromNow(24), endAt: hoursFromNow(25) })
    },
    answers: [],
  },
  {
    what: 'handed to another user (the owner)',
    seed: {},
    scopes: EVERY_SCOPE,
    answer: 'did',
    change: (event) => changeEvent(event.id, { userId: OTHER }),
    answers: [],
  },
]

describe('log_check_in: an event changed after the core’s reads', () => {
  it.each(RACED_CHECK_INS)(
    '$what: the status UPDATE refuses it and nothing is written',
    async ({ seed, scopes, answer, change, answers }) => {
      const event = await seedEvent(seed)
      let changed: EventRow | undefined
      const raced = justBefore(STATUS_UPDATE, async () => {
        await change(event)
        changed = await eventRow(event.id)
      })

      const reply = await call(
        'log_check_in',
        { eventId: event.id, answer, note: 'Raced' },
        actor(scopes),
      )

      expect(raced()).toBe(true)
      expectRefused(reply, CHECK_IN_WINDOW_ERROR)
      expect(changed).toBeDefined()
      expect(await eventRow(event.id)).toEqual(changed)
      expect(await answersOf(event.id)).toEqual(answers)
    },
  )

  it('a did saved since is not replaced by a didnt without cybond.write (the upsert’s WHERE)', async () => {
    const event = await seedEvent()
    const raced = justBefore(ANSWER_UPSERT, () => seedCheckIn(event, 'done'))

    const reply = await call(
      'log_check_in',
      { eventId: event.id, answer: 'didnt', note: 'Raced' },
      actor(CHECKINS_ONLY),
    )

    expect(raced()).toBe(true)
    expectRefused(reply, WRITE_FAILED)
    expect(await answersOf(event.id)).toEqual([['done', 'kept note']])
    // The status UPDATE had run: it set a pending event to pending.
    expect(await eventRow(event.id)).toMatchObject({ status: 'pending', title: 'Seeded' })
  })

  it('with cybond.write the same didnt replaces the did saved since', async () => {
    const event = await seedEvent()
    const raced = justBefore(ANSWER_UPSERT, () => seedCheckIn(event, 'done'))

    expectSaved(await call('log_check_in', { eventId: event.id, answer: 'didnt', note: 'Raced' }))

    expect(raced()).toBe(true)
    expect(await answersOf(event.id)).toEqual([[SKIPPED, 'Raced']])
    expect(await eventRow(event.id)).toMatchObject({ status: 'pending' })
  })

  it('a session check-in saved since is not replaced (the upsert’s route_id IS NULL)', async () => {
    const event = await seedEvent()
    const raced = justBefore(ANSWER_UPSERT, () => seedCheckIn(event, 'done', 'main'))

    const reply = await call(
      'log_check_in',
      { eventId: event.id, answer: 'did', note: 'Raced' },
      actor(CHECKINS_ONLY),
    )

    expect(raced()).toBe(true)
    expectRefused(reply, WRITE_FAILED)
    expect(await answersOf(event.id)).toEqual([['done', 'kept note']])
    // The status UPDATE had run before the session's save landed.
    expect(await eventRow(event.id)).toMatchObject({ status: 'completed' })
  })
})

describe('another user’s rows, refused by the statement’s own user_id (the core, the owner’s id)', () => {
  // The tool case "another user's event" is answered by a read in front. Here
  // each statement's own owner condition is the last thing that can refuse:
  // the core is called with the other user's ids where it reads nothing
  // first, a row of the other user's is planted where only the statement
  // reaches it, and where a read stands in front the row is handed to the
  // other user just before the statement. The planted rows and the hand-over
  // are not app races; they put the statement alone in front of a row it must
  // not touch.
  const OPTIONS: readonly [string, WriteOptions][] = [
    ['with unlessFixed', UNLESS_FIXED],
    ['without it', {}],
  ]

  async function checkInOwnersOf(eventId: string): Promise<string[]> {
    const rows = await db
      .select({ userId: checkIns.userId })
      .from(checkIns)
      .where(eq(checkIns.eventId, eventId))
    return rows.map((row) => row.userId)
  }

  it.each(['this', 'series'] as const)(
    'getWriteTargetFor answers Not found for their fixed event (scope %s)',
    async (scope) => {
      const seriesId = await seedSeries({}, OTHER)
      const theirs = await seedEvent({ seriesId, fixed: true }, OTHER)

      expect(await getWriteTargetFor(OWNER, { id: theirs.id, scope })).toEqual({ error: NOT_FOUND })
    },
  )

  it.each(OPTIONS)(
    'updateEventFor and deleteEventFor %s refuse their event as not found',
    async (_what, options) => {
      const theirs = await seedEvent({ location: 'Theirs' }, OTHER)

      expect(await updateEventFor(OWNER, { id: theirs.id, title: 'Taken' }, options)).toEqual({
        error: NOT_FOUND,
      })
      expect(await deleteEventFor(OWNER, { id: theirs.id }, options)).toEqual({ error: NOT_FOUND })

      expect(await eventRow(theirs.id)).toEqual(theirs)
    },
  )

  it.each(OPTIONS)(
    'updateEventFor %s: the UPDATE writes nothing to a row handed over after its read',
    async (_what, options) => {
      const event = await seedEvent()
      let handed: EventRow | undefined
      const raced = justBefore(EVENT_UPDATE, async () => {
        await changeEvent(event.id, { userId: OTHER })
        handed = await eventRow(event.id)
      })

      const result = await updateEventFor(OWNER, { id: event.id, title: 'Taken' }, options)

      expect(raced()).toBe(true)
      expect(result).toEqual({ error: NOT_FOUND })
      expect(handed).toMatchObject({ userId: OTHER, title: 'Seeded' })
      expect(await eventRow(event.id)).toEqual(handed)
    },
  )

  it.each(OPTIONS)(
    'deleteSeriesFor %s refuses their series as not found, and keeps its occurrence',
    async (_what, options) => {
      const seriesId = await seedSeries({}, OTHER)
      const upcoming = await seedEvent(
        { seriesId, startAt: hoursFromNow(24), endAt: hoursFromNow(25) },
        OTHER,
      )
      const before = await seriesRowOf(seriesId)

      expect(await deleteSeriesFor(OWNER, { id: seriesId, mode: 'deleteFuture' }, options)).toEqual(
        {
          error: NOT_FOUND,
        },
      )

      expect(await seriesRowOf(seriesId)).toEqual(before)
      expect(await eventRow(upcoming.id)).toEqual(upcoming)
    },
  )

  it.each(OPTIONS)(
    'updateSeriesOccurrencesFor %s leaves their occurrence planted in the series',
    async (_what, options) => {
      const seriesId = await seedSeries()
      const next = { seriesId, startAt: hoursFromNow(24), endAt: hoursFromNow(25) }
      const named = await seedEvent(next)
      const theirs = await seedEvent(
        { ...next, startAt: hoursFromNow(48), endAt: hoursFromNow(49) },
        OTHER,
      )

      expect(
        await updateSeriesOccurrencesFor(
          OWNER,
          { eventId: named.id, fields: { title: 'Changed' } },
          options,
        ),
      ).toEqual({ data: { count: 1 } })

      expect(await eventRow(named.id)).toMatchObject({ title: 'Changed' })
      expect(await eventRow(theirs.id)).toEqual(theirs)
    },
  )

  it('getWriteTargetFor: their series, and their fixed occurrence in the owner’s, do not count', async () => {
    const theirSeries = await seedSeries({ fixed: true }, OTHER)
    const inTheirs = await seedEvent({ seriesId: theirSeries })
    const seriesId = await seedSeries()
    const named = await seedEvent({ seriesId })
    await seedEvent({ seriesId, fixed: true }, OTHER)

    expect(await getWriteTargetFor(OWNER, { id: inTheirs.id, scope: 'series' })).toEqual({
      error: NOT_FOUND,
    })
    expect(await getWriteTargetFor(OWNER, { id: named.id, scope: 'series' })).toEqual({
      data: { seriesId, fixed: false, seriesPattern: 'Every week' },
    })
    // One occurrence of their series: the series read's own user_id keeps
    // their series' words (and its fixed flag) out of the answer.
    expect(await getWriteTargetFor(OWNER, { id: inTheirs.id, scope: 'this' })).toEqual({
      data: { seriesId: theirSeries, fixed: false, seriesPattern: null },
    })
  })

  it.each(OPTIONS)(
    'updateSeriesOccurrencesFor %s: their event, and the owner’s event in their series, are not found',
    async (_what, options) => {
      const seriesId = await seedSeries()
      const theirs = await seedEvent({ seriesId }, OTHER)
      const theirSeries = await seedSeries({}, OTHER)
      const inTheirs = await seedEvent({ seriesId: theirSeries })
      const before = [await seriesRowOf(seriesId), await seriesRowOf(theirSeries)]
      const fields = { title: 'Changed' }

      for (const eventId of [theirs.id, inTheirs.id]) {
        expect(await updateSeriesOccurrencesFor(OWNER, { eventId, fields }, options)).toEqual({
          error: NOT_FOUND,
        })
      }

      expect([await seriesRowOf(seriesId), await seriesRowOf(theirSeries)]).toEqual(before)
      expect(await eventRow(theirs.id)).toEqual(theirs)
      expect(await eventRow(inTheirs.id)).toEqual(inTheirs)
    },
  )

  it('with unlessFixed, their fixed row planted in the owner’s series does not close it', async () => {
    const seriesId = await seedSeries()
    const named = await seedEvent({ seriesId, startAt: hoursFromNow(24), endAt: hoursFromNow(25) })
    const theirs = await seedEvent({ seriesId, fixed: true }, OTHER)
    const fields = { title: 'Changed' }

    expect(
      await updateSeriesOccurrencesFor(OWNER, { eventId: named.id, fields }, UNLESS_FIXED),
    ).toEqual({ data: { count: 1 } })
    expect(await seriesRowOf(seriesId)).toMatchObject(fields)
    expect(
      await deleteSeriesFor(OWNER, { id: seriesId, mode: 'deleteFuture' }, UNLESS_FIXED),
    ).toEqual({ data: { success: true } })

    expect(await seriesExists(seriesId)).toBe(false)
    expect(await eventRow(named.id)).toBeUndefined()
    // Past, so neither statement reached it; the foreign key emptied its series.
    expect(await eventRow(theirs.id)).toMatchObject({ userId: OTHER, fixed: true, seriesId: null })
  })

  it('log_check_in: the upsert does not replace their answer planted on the event', async () => {
    const event = await seedEvent()
    await seedCheckIn({ ...event, userId: OTHER }, SKIPPED)

    const reply = await call('log_check_in', { eventId: event.id, answer: 'did', note: 'Taken' })

    expectRefused(reply, WRITE_FAILED)
    expect(await answersOf(event.id)).toEqual([[SKIPPED, 'kept note']])
    expect(await checkInOwnersOf(event.id)).toEqual([OTHER])
    // The status UPDATE had run: the event is the owner's.
    expect(await eventRow(event.id)).toMatchObject({ status: 'completed' })
  })
})
