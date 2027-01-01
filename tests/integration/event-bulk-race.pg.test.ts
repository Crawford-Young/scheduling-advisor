import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The calendar's bulk actions on a real Postgres (#247, docs/agents/calendar.md):
// `moveEvents`, `deleteEvents` and `editEvents` read ownership and `fixed`,
// then write. Each write is ONE statement that checks every row again itself
// (a count of the caller's selected rows, fixed ones left out unless the
// person confirmed, locked `for update`), so a row deleted or fixed between
// the read and the write leaves every row as it was, not the rest written.
// The other write is the app's own row change, committed just before the
// action's statement is sent (`justBefore`), or held uncommitted in a sleeping
// batch while the action's statement starts. Only the session (auth()), the
// limiter, `server-only` and `next/cache` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))

import { asc, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, users } from '@/db/schema'
import { deleteEvents, editEvents, moveEvents } from '@/server/actions/event-bulk'
import { moveEventRows } from '@/server/event-moves'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '24700000-0000-4000-8000-000000000247'
const OTHER = '24700000-0000-4000-8000-000000000248'
const MS_PER_HOUR = 60 * 60 * 1000
const MS_PER_DAY = 24 * MS_PER_HOUR
const BASE = new Date('2026-03-02T09:00:00.000Z')
const MOVED = new Date(BASE.getTime() + MS_PER_DAY)
const NOT_FOUND = { error: 'Not found' }
/** How long the in-flight delete holds its row uncommitted. */
const IN_FLIGHT_SECONDS = 1
const POLL_MS = 20
const POLL_ATTEMPTS = 100

/** The bulk move's one statement and the edit's (both an UPDATE of events). */
const EVENTS_UPDATE = 'update "events"'
/** The bulk delete's one statement, which notes the days it empties too. */
const EVENTS_DELETE = 'with "deleted" as (delete from "events"'

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-247@example.test', name: 'Owner', username: 'pg_247' },
    { id: OTHER, email: 'pg-248@example.test', name: 'Other', username: 'pg_248' },
  ])
})

beforeEach(() => {
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
})

afterEach(async () => {
  restoreFetch()
  await db.delete(events).where(inArray(events.userId, [OWNER, OTHER]))
})

/** One hour-long event at BASE for `userId`. */
async function seed(title: string, userId = OWNER): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({ userId, title, startAt: BASE, endAt: new Date(BASE.getTime() + MS_PER_HOUR) })
    .returning({ id: events.id })
  return row!.id
}

function moveOf(id: string): { id: string; startAt: string; endAt: string } {
  return {
    id,
    startAt: MOVED.toISOString(),
    endAt: new Date(MOVED.getTime() + MS_PER_HOUR).toISOString(),
  }
}

interface Stored {
  readonly title: string
  readonly startAt: Date | null
  readonly color: string | null
}

/** The owner's events as stored, by title. */
async function stored(): Promise<Stored[]> {
  const rows = await db
    .select({ title: events.title, startAt: events.startAt, color: events.color })
    .from(events)
    .where(eq(events.userId, OWNER))
    .orderBy(asc(events.title))
  return rows
}

function untouched(...titles: string[]): Stored[] {
  return titles.map((title) => ({ title, startAt: BASE, color: null }))
}

const remove = (id: string) => () => db.delete(events).where(eq(events.id, id))
const fix = (id: string) => () => db.update(events).set({ fixed: true }).where(eq(events.id, id))

describe('a row gone between the read and the write (#247)', () => {
  it('moveEvents moves none of the rest', async () => {
    const run = await seed('Run')
    const read = await seed('Read')
    const raced = justBefore(EVENTS_UPDATE, remove(read))

    const result = await moveEvents({ moves: [moveOf(run), moveOf(read)] })

    expect(raced()).toBe(true)
    expect(result).toEqual(NOT_FOUND)
    expect(await stored()).toEqual(untouched('Run'))
  })

  it('deleteEvents deletes none of the rest', async () => {
    const run = await seed('Run')
    const read = await seed('Read')
    const raced = justBefore(EVENTS_DELETE, remove(read))

    const result = await deleteEvents({ ids: [run, read] })

    expect(raced()).toBe(true)
    expect(result).toEqual(NOT_FOUND)
    expect(await stored()).toEqual(untouched('Run'))
  })

  it('editEvents edits none of the rest', async () => {
    const run = await seed('Run')
    const read = await seed('Read')
    const raced = justBefore(EVENTS_UPDATE, remove(read))

    const result = await editEvents({ ids: [run, read], patch: { color: 'blue' } })

    expect(raced()).toBe(true)
    expect(result).toEqual(NOT_FOUND)
    expect(await stored()).toEqual(untouched('Run'))
  })
})

describe('a row fixed between the read and the write (#247)', () => {
  it('moveEvents moves nothing without the confirmation', async () => {
    const run = await seed('Run')
    const read = await seed('Read')
    const raced = justBefore(EVENTS_UPDATE, fix(read))

    const result = await moveEvents({ moves: [moveOf(run), moveOf(read)] })

    expect(raced()).toBe(true)
    expect(result).toEqual({ error: 'This event is fixed' })
    expect(await stored()).toEqual(untouched('Read', 'Run'))
  })

  it('deleteEvents deletes nothing without the confirmation', async () => {
    const run = await seed('Run')
    const read = await seed('Read')
    const raced = justBefore(EVENTS_DELETE, fix(read))

    const result = await deleteEvents({ ids: [run, read] })

    expect(raced()).toBe(true)
    expect(result).toEqual({ error: 'This event is fixed' })
    expect(await stored()).toEqual(untouched('Read', 'Run'))
  })

  it('editEvents edits nothing without the confirmation', async () => {
    const run = await seed('Run')
    const read = await seed('Read')
    const raced = justBefore(EVENTS_UPDATE, fix(read))

    const result = await editEvents({ ids: [run, read], patch: { color: 'blue' } })

    expect(raced()).toBe(true)
    expect(result).toEqual({ error: 'This event is fixed' })
    expect(await stored()).toEqual(untouched('Read', 'Run'))
  })

  it('a confirmed call (allowFixed) still writes every row', async () => {
    const run = await seed('Run')
    const read = await seed('Read')
    const raced = justBefore(EVENTS_UPDATE, fix(read))

    const result = await moveEvents({ moves: [moveOf(run), moveOf(read)], allowFixed: true })

    expect(raced()).toBe(true)
    expect(result).toHaveProperty('data')
    expect(await stored()).toEqual([
      { title: 'Read', startAt: MOVED, color: null },
      { title: 'Run', startAt: MOVED, color: null },
    ])
  })
})

const HOUR_END = new Date(BASE.getTime() + MS_PER_HOUR)
const LATER_END = new Date(BASE.getTime() + 2 * MS_PER_HOUR)
const SEEN = { startAt: BASE.toISOString(), endAt: HOUR_END.toISOString(), allDay: false }

const seenMoveOf = (id: string) => ({ ...moveOf(id), timeSeen: SEEN })
const lengthen = (id: string) => () =>
  db.update(events).set({ endAt: LATER_END }).where(eq(events.id, id))
const toAllDay = (id: string) => () =>
  db.update(events).set({ allDay: true }).where(eq(events.id, id))

async function endOf(id: string): Promise<Date | null> {
  const [row] = await db.select({ endAt: events.endAt }).from(events).where(eq(events.id, id))
  return row!.endAt
}

describe('a move made against a time (timeSeen)', () => {
  it('moves events whose time still reads so', async () => {
    const run = await seed('Run')
    const read = await seed('Read')

    const result = await moveEvents({ moves: [seenMoveOf(run), seenMoveOf(read)] })

    expect(result).toHaveProperty('data')
    expect(await stored()).toEqual([
      { title: 'Read', startAt: MOVED, color: null },
      { title: 'Run', startAt: MOVED, color: null },
    ])
  })

  it.each([
    ['lengthened', lengthen, { ...SEEN, endAt: LATER_END.toISOString() }],
    ['made all-day', toAllDay, { ...SEEN, allDay: true }],
  ])('moves none when one is %s after the read', async (_label, change, current) => {
    const run = await seed('Run')
    const read = await seed('Read')
    const raced = justBefore(EVENTS_UPDATE, change(read))

    const result = await moveEvents({ moves: [seenMoveOf(run), seenMoveOf(read)] })

    expect(raced()).toBe(true)
    expect(result).toMatchObject({ retimed: [{ id: read, current }] })
    expect(await stored()).toEqual(untouched('Read', 'Run'))
  })

  it('waits for a change in flight, and keeps what it stored', async () => {
    const read = await seed('Read')
    const inFlight = db.batch([
      lengthen(read)(),
      db.execute(sql`select pg_sleep(${IN_FLIGHT_SECONDS})`),
    ])
    await untilActivity(
      sql`ltrim(query) like 'select pg_sleep(%'`,
      'the in-flight change never reached its sleep',
    )

    const moving = moveEvents({ moves: [seenMoveOf(read)] })
    await untilActivity(
      sql`wait_event_type = 'Lock' and ltrim(query) like ${`${EVENTS_UPDATE}%`}`,
      'the move never waited on the in-flight change',
    )
    const result = await moving
    await inFlight

    expect(result).toHaveProperty('retimed')
    expect(await stored()).toEqual(untouched('Read'))
    expect(await endOf(read)).toEqual(LATER_END)
  })
})

describe('the move statement on its own (#247)', () => {
  it("moves nothing when one id is another user's", async () => {
    const mine = await seed('Run')
    const theirs = await seed('Swim', OTHER)

    const rows = await moveEventRows(db, {
      userId: OWNER,
      moves: [moveOf(mine), moveOf(theirs)],
      now: new Date(),
    })

    expect(rows).toEqual([])
    expect(await stored()).toEqual(untouched('Run'))
  })
})

/**
 * Answers once another connection's activity matches `condition` (a column
 * test on `pg_stat_activity`); throws `never` when none does in time, so a
 * race that was not played fails instead of passing.
 */
async function untilActivity(condition: SQL, never: string): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    await db.execute(sql`select pg_stat_clear_snapshot()`)
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where pid <> pg_backend_pid() and ${condition}`,
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  throw new Error(never)
}

describe('a delete in flight when the write starts (#247)', () => {
  // The delete has removed its row but not committed when the action's write
  // starts, so the write's snapshot still counts every row. The write must
  // wait for that row (its `for update`) and count again once the delete
  // commits: an unlocked count passes, then the UPDATE skips the deleted row
  // and moves the rest.
  it('moveEvents moves none of the rest', async () => {
    const run = await seed('Run')
    const read = await seed('Read')
    const inFlight = db.batch([
      db.delete(events).where(eq(events.id, read)),
      db.execute(sql`select pg_sleep(${IN_FLIGHT_SECONDS})`),
    ])
    await untilActivity(
      sql`ltrim(query) like 'select pg_sleep(%'`,
      'the in-flight delete never reached its sleep',
    )

    const moving = moveEvents({ moves: [moveOf(run), moveOf(read)] })
    await untilActivity(
      sql`wait_event_type = 'Lock' and ltrim(query) like ${`${EVENTS_UPDATE}%`}`,
      'the move never waited on the in-flight delete',
    )
    const result = await moving
    await inFlight

    expect(result).toEqual(NOT_FOUND)
    expect(await stored()).toEqual(untouched('Run'))
  })
})
