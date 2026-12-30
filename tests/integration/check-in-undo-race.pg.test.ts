import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A first check-in against the Undo of a merge, on a real Postgres and through
// the app's own saves and Undo (docs/agents/sessions-and-check-ins.md). Undo
// locks the merged series, then its events. A check-in's foreign keys lock the
// event, then the series: the opposite order, so each could wait on the other,
// a deadlock. `holdAfter` holds one side's own transaction open in its middle
// until the other waits on a lock. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }))

import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, events, eventSeries, seriesMergeEvents, seriesMerges, users } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { saveDayCheckInFor } from '@/server/core/check-ins'
import { createSeriesFor } from '@/server/core/series'
import {
  mergeSeriesFor,
  SERIES_MERGE_UNDO_MOVED,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { resetDatabase } from '../e2e/support/database'
import { HOLD_STATEMENT, holdAfter, restoreFetch } from './support/race'
import { saveWholeCheckIn } from './support/session-check-in'

const OWNER = '57200000-0000-4000-8000-000000000057'
const ZONE = 'Europe/Berlin'
const MONDAY = 1
const TUESDAY = 2
const START_MINUTES = 9 * 60
const DURATION_MIN = 30
const POLL_MS = 20
const POLL_ATTEMPTS = 100
/** Undo's batch: its guard claims the merge record. */
const UNDO_GUARD = 'with "claimed"'
const CHECK_IN_INSERT = 'insert into "check_ins"'
const DAY_SAVED = { data: { savedAt: expect.any(String) } }
const SAVED = { data: { ...DAY_SAVED.data, results: expect.any(Array) } }

const isSeriesLock = (statement: string): boolean =>
  statement.startsWith('select') &&
  statement.includes('from "event_series"') &&
  statement.endsWith('for update')
const isCheckInInsert = (statement: string): boolean => statement.startsWith(CHECK_IN_INSERT)

/** One plan for both series. */
const DETAILS: DetailBlock[] = [
  {
    id: 'ex',
    kind: 'exercise',
    shared: false,
    plan: {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: [
            {
              id: 'plank',
              name: 'Plank',
              dose: { kind: 'hold', holds: 3, holdSec: 30 },
              cues: ['Brace'],
            },
          ],
        },
      ],
    },
  },
]

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-572@example.test', name: 'Owner', username: 'pg_572' })
})

beforeEach(async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  await db.delete(checkIns).where(eq(checkIns.userId, OWNER))
  await db.delete(seriesMerges).where(eq(seriesMerges.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.update(eventSeries).set({ mergedIntoId: null }).where(eq(eventSeries.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

afterEach(() => {
  restoreFetch()
})

async function seedSeries(title: string, weekday: number): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'weekly',
    weekdays: [weekday],
    startMinutes: START_MINUTES,
    durationMin: DURATION_MIN,
    timeZone: ZONE,
    details: DETAILS,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

interface Merged {
  readonly push: string
  readonly pull: string
  /** The merged series, and the merge Undo takes back. */
  readonly gym: string
  readonly mergeId: string
  /** A session of Push, and one of Pull, that the merge moved onto the merged series. */
  readonly pushEvent: string
  readonly pullEvent: string
}

/** The first upcoming session the merge moved from `sourceId`, read back on the merged series. */
async function movedFrom(mergeId: string, gym: string, sourceId: string): Promise<string> {
  const [moved] = await db
    .select({ id: events.id })
    .from(events)
    .innerJoin(seriesMergeEvents, eq(seriesMergeEvents.eventId, events.id))
    .where(
      and(
        eq(seriesMergeEvents.mergeId, mergeId),
        eq(seriesMergeEvents.kind, 'reparented'),
        eq(seriesMergeEvents.fromSeriesId, sourceId),
        eq(events.seriesId, gym),
        gt(events.startAt, new Date()),
      ),
    )
    .orderBy(asc(events.startAt))
    .limit(1)
  if (moved === undefined) throw new Error('the merge moved no session')
  return moved.id
}

/** Push on Mondays and Pull on Tuesdays, merged into Gym. */
async function seedMerged(): Promise<Merged> {
  const push = await seedSeries('Push', MONDAY)
  const pull = await seedSeries('Pull', TUESDAY)
  const result = await mergeSeriesFor(OWNER, { seriesIds: [push, pull], title: 'Gym' })
  if (!('data' in result)) throw new Error(`the merge was refused: ${JSON.stringify(result)}`)
  const { seriesId: gym, mergeId } = result.data
  return {
    push,
    pull,
    gym,
    mergeId,
    pushEvent: await movedFrom(mergeId, gym, push),
    pullEvent: await movedFrom(mergeId, gym, pull),
  }
}

/** Answers once the held transaction is in its wait, its locks taken; throws when it never is. */
async function untilHeld(): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state = 'active' and starts_with(ltrim(query), ${HOLD_STATEMENT})`,
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  throw new Error('the held transaction never reached its wait')
}

/** Each event with its check-in, by event id. */
async function checkedIn(ids: readonly string[]): Promise<unknown[]> {
  return db
    .select({
      id: events.id,
      seriesId: events.seriesId,
      status: events.status,
      checkInSeriesId: checkIns.seriesId,
    })
    .from(events)
    .innerJoin(checkIns, eq(checkIns.eventId, events.id))
    .where(inArray(events.id, [...ids]))
    .orderBy(asc(events.id))
}

/** All an Undo writes, but for the status a check-in gives its own event. */
async function undoRows(checkedInId: string): Promise<unknown> {
  const rows = await db
    .select()
    .from(events)
    .where(eq(events.userId, OWNER))
    .orderBy(asc(events.id))
  return {
    events: rows.map((row) =>
      row.id === checkedInId ? { ...row, status: null, updatedAt: null } : row,
    ),
    series: await db
      .select()
      .from(eventSeries)
      .where(eq(eventSeries.userId, OWNER))
      .orderBy(asc(eventSeries.id)),
    merges: await db.select().from(seriesMerges).where(eq(seriesMerges.userId, OWNER)),
  }
}

/** The session page's save. No measured value, so it moves no plan. */
const saveSession = (eventId: string): Promise<unknown> =>
  saveWholeCheckIn({ eventId, routeId: 'main', results: [{ itemId: 'plank', status: 'done' }] })

/** The day's save, "did it" for each event. */
const saveDay = (eventIds: readonly string[]): Promise<unknown> =>
  saveDayCheckInFor(OWNER, { entries: eventIds.map((eventId) => ({ eventId, answer: 'did' })) })

interface RaceCase {
  readonly name: string
  /** The sessions checked in, each with the series Undo gives it back to. */
  readonly sessions: (merged: Merged) => readonly { readonly id: string; readonly source: string }[]
  readonly save: (ids: readonly string[]) => Promise<unknown>
  readonly answer: typeof DAY_SAVED
}

const CASES: readonly RaceCase[] = [
  {
    name: 'saveCheckInChanges, on one session',
    sessions: ({ push, pushEvent }) => [{ id: pushEvent, source: push }],
    save: ([id]) => saveSession(id!),
    answer: SAVED,
  },
  {
    name: 'saveDayCheckInFor, with one entry',
    sessions: ({ pull, pullEvent }) => [{ id: pullEvent, source: pull }],
    save: saveDay,
    answer: DAY_SAVED,
  },
  {
    name: 'saveDayCheckInFor, with entries of two source series',
    sessions: ({ push, pull, pushEvent, pullEvent }) => [
      { id: pushEvent, source: push },
      { id: pullEvent, source: pull },
    ],
    save: saveDay,
    answer: DAY_SAVED,
  },
]

describe('a first check-in while an Undo is between its series lock and its events lock', () => {
  it.each(CASES)('$name: both land, on the source series', async ({ sessions, save, answer }) => {
    const merged = await seedMerged()
    const checked = sessions(merged)
    const { refused } = holdAfter(UNDO_GUARD, isSeriesLock)
    const undoing = undoSeriesMergeFor(OWNER, { mergeId: merged.mergeId })
    await untilHeld()

    const [saved, undone] = await Promise.all([save(checked.map(({ id }) => id)), undoing])

    expect(saved, `the save's answer; Postgres refused with [${refused.join()}]`).toEqual(answer)
    expect(undone).toEqual({ data: { seriesIds: [merged.push, merged.pull] } })
    // No deadlock, and nothing else refused and tried again.
    expect(refused).toEqual([])
    expect(await checkedIn(checked.map(({ id }) => id))).toEqual(
      checked
        .map(({ id, source }) => ({
          id,
          seriesId: source,
          status: 'completed',
          checkInSeriesId: source,
        }))
        .sort((a, b) => (a.id < b.id ? -1 : 1)),
    )
    expect(await db.select().from(eventSeries).where(eq(eventSeries.id, merged.gym))).toEqual([])
  })
})

describe('an Undo while a first check-in is still uncommitted', () => {
  it('waits for it, then refuses with nothing written, and the check-in is kept', async () => {
    const { gym, mergeId, pushEvent } = await seedMerged()
    const before = await undoRows(pushEvent)
    // The save commits only once Undo waits on a lock, or it raises.
    const { refused } = holdAfter(CHECK_IN_INSERT, isCheckInInsert)
    const saving = saveSession(pushEvent)
    await untilHeld()

    const [undone, saved] = await Promise.all([undoSeriesMergeFor(OWNER, { mergeId }), saving])

    expect(undone).toEqual({ error: SERIES_MERGE_UNDO_MOVED })
    expect(saved).toEqual(SAVED)
    // Undo answers the same words when it loses a deadlock: the one refusal
    // here is its guard's (22P02), not that.
    expect(refused).toEqual(['22P02'])
    expect(await undoRows(pushEvent)).toEqual(before)
    expect(await checkedIn([pushEvent])).toEqual([
      { id: pushEvent, seriesId: gym, status: 'completed', checkInSeriesId: gym },
    ])
  })
})
