import { beforeAll, describe, expect, it, vi } from 'vitest'

// The MCP write tools against a real Postgres (docs/agents/testing-and-qa.md,
// "Postgres integration tests"): every guard, conditional delete and
// no-downgrade statement of src/server/core runs here as the SQL the app
// sends, through the in-process MCP server (so scope checks run too) and the
// app's own neon-http client pointed at the e2e Neon shim. Each case reads
// the rows back after the call: a refusal must leave them as they were.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, events, eventSeries, goals, users } from '@/db/schema'
import { SESSION_CHECK_IN_ERROR } from '@/lib/day-check-in'
import type { McpActor, McpScope } from '@/server/mcp/actor'
import { createMcpServer, type WriteHooks } from '@/server/mcp/server'
import {
  FIXED_EVENT_MESSAGE,
  GOAL_CHECK_IN_SCOPE_MESSAGE,
  GOAL_DONE_EVENT_MESSAGE,
  REOPEN_SCOPE_MESSAGE,
} from '@/server/mcp/write-tools'
import { connectTo, type ToolCallReply } from '../mocks/mcp-connection'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '0a000000-0000-4000-8000-00000000000a'
const OTHER = '0b000000-0000-4000-8000-00000000000b'
const EVERY_SCOPE: readonly McpScope[] = ['cybond.read', 'cybond.write', 'cybond.checkins']
const CHECKINS_ONLY: readonly McpScope[] = ['cybond.checkins']
const MS_PER_HOUR = 3_600_000
const SKIPPED = 'skipped'
const NOT_FOUND = 'Not found'
const EVENT_NOT_FOUND = 'Event not found'

type EventRow = typeof events.$inferSelect
type NewEvent = Partial<typeof events.$inferInsert>

const ALLOW_WRITES: WriteHooks = {
  beforeWrite: async () => 'allow',
  afterWrite: async () => undefined,
}

function actor(scopes: readonly McpScope[] = EVERY_SCOPE, userId: string = OWNER): McpActor {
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
  as: McpActor = actor(),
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

async function seedGoal(doneEventId: string, userId: string = OWNER): Promise<string> {
  const [row] = await db
    .insert(goals)
    .values({ userId, title: 'Seeded goal', startedOn: '2026-01-01', doneEventId })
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
  await db.insert(checkIns).values({
    userId: event.userId,
    eventId: event.id,
    routeId,
    occurredAt: event.startAt!,
    results: [{ itemId: '__event__', status, note: 'kept note' }] as never,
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
    const [first] = row.results as unknown as { status: string; note?: string }[]
    return [first?.status, first?.note] satisfies SavedAnswer
  })
}

async function seedSeries(userId: string = OWNER): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({ userId, title: 'Seeded series', freq: 'weekly', startMinutes: 600, durationMin: 60 })
    .returning({ id: eventSeries.id })
  return row!.id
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

    expectSaved(await call('delete_event', { id: event.id, scope: 'this' }))

    expect(await eventRow(event.id)).toBeUndefined()
    const kept = await db.select().from(checkIns).where(eq(checkIns.occurredAt, event.startAt!))
    expect(kept).toHaveLength(1)
    expect(kept[0]).toMatchObject({ userId: OWNER, eventId: null })
  })

  it('a goal’s done event is refused: event and goal intact; allowed once the goal lets go', async () => {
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
    const seriesId = await seedSeries(OTHER)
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
