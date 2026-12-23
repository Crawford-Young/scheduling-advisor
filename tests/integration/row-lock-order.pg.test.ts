import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Writes of several rows at once, two at a time, on a real Postgres and through
// the app's own actions. Each must lock its rows in one order, event id
// ascending (docs/agents/sessions-and-check-ins.md), or each can hold a row the
// other wants: a deadlock. A third transaction holds the middle one of three
// rows until both writes wait on a lock, so each has taken what comes before it
// in its own order. Then it lets go. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }))

import { and, asc, eq, gt, inArray, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, events, eventSeries, seriesMerges, users } from '@/db/schema'
import { editEvents } from '@/server/actions/event-bulk'
import { saveDayCheckInFor } from '@/server/core/check-ins'
import { createSeriesFor } from '@/server/core/series'
import { mergeSeriesFor, undoSeriesMergeFor } from '@/server/core/series-merge'
import { resetDatabase } from '../e2e/support/database'
import { HOLD_STATEMENT, holdAfter, restoreFetch } from './support/race'

const OWNER = '57200000-0000-4000-8000-000000000058'
const MS_PER_HOUR = 3_600_000
const MONDAY = 1
const TUESDAY = 2
const POLL_MS = 20
const POLL_ATTEMPTS = 100
const BOTH = 2
const SAVED = { data: { savedAt: expect.any(String) } }
/** What the bulk edit sets. */
const EDITED = 'blue'

/** Event ids in ascending order, as text and as uuids. */
const eventId = (n: number): string => `57200000-0000-4000-8000-${String(n).padStart(12, '0')}`
const FIRST = eventId(1)
const MIDDLE = eventId(2)
const LAST = eventId(3)
const ASCENDING = [FIRST, MIDDLE, LAST]
const DESCENDING = [LAST, MIDDLE, FIRST]

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-572b@example.test', name: 'Owner', username: 'pg_572b' })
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

/** Three one-off events of today, stored from the last id to the first: a scan meets them that way. */
async function seedDay(): Promise<void> {
  const startAt = new Date(Date.now() - MS_PER_HOUR)
  for (const id of DESCENDING) {
    await db.insert(events).values({
      id,
      userId: OWNER,
      title: 'Errand',
      startAt,
      endAt: new Date(startAt.getTime() + MS_PER_HOUR),
    })
  }
}

/** Answers once `waiters` connections wait on a lock behind the held transaction. */
async function untilWaiting(waiters: number): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() having count(*) filter (where state = 'active' and starts_with(ltrim(query), ${HOLD_STATEMENT})) = 1 and count(*) filter (where wait_event_type = 'Lock') >= ${waiters}`,
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  throw new Error(`the held transaction never had ${waiters} behind it`)
}

type Hold = 'update' | 'no key update'

/**
 * Holds one event's row, starts `first`, starts `second` once `first` waits on
 * a lock, and lets the row go once both do. Answers what each answered and
 * every SQLSTATE Postgres refused with.
 */
async function race(
  held: { readonly id: string; readonly hold: Hold; readonly checkIn?: boolean },
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<{ readonly answers: readonly unknown[]; readonly refused: readonly string[] }> {
  const { refused } = holdAfter('select "id"', () => true, BOTH)
  const holding = (
    held.checkIn === true
      ? db.select({ id: checkIns.id }).from(checkIns).where(eq(checkIns.eventId, held.id))
      : db.select({ id: events.id }).from(events).where(eq(events.id, held.id))
  )
    .for(held.hold)
    .then((rows) => rows)
  await untilWaiting(0)
  const one = first()
  await untilWaiting(1)
  const [answer, other] = await Promise.all([one, second(), holding])
  return { answers: [answer, other], refused }
}

/** The day's save, "did it" for each event, in the order given. */
const saveDay = (ids: readonly string[]): Promise<unknown> =>
  saveDayCheckInFor(OWNER, { entries: ids.map((id) => ({ eventId: id, answer: 'did' })) })

const editInBulk = (ids: readonly string[]): Promise<unknown> =>
  editEvents({ ids, patch: { color: EDITED } })

async function savedDay(): Promise<unknown> {
  return db
    .select({
      id: events.id,
      status: events.status,
      color: events.color,
      checkedIn: checkIns.eventId,
    })
    .from(events)
    .leftJoin(checkIns, eq(checkIns.eventId, events.id))
    .where(eq(events.userId, OWNER))
    .orderBy(asc(events.id))
}

const dayRows = (color: string | null): unknown =>
  ASCENDING.map((id) => ({ id, status: 'completed', color, checkedIn: id }))

describe('two day saves of the same events in opposite order', () => {
  it('both land', async () => {
    await seedDay()
    expect(await saveDay([MIDDLE])).toEqual(SAVED)

    const { answers, refused } = await race(
      { id: MIDDLE, hold: 'update', checkIn: true },
      () => saveDay(ASCENDING),
      () => saveDay(DESCENDING),
    )

    expect(refused).toEqual([])
    expect(answers).toEqual([SAVED, SAVED])
    expect(await savedDay()).toEqual(dayRows(null))
  })
})

describe('a day save against a bulk edit of the same events', () => {
  it.each([
    // The check-ins' foreign keys wait for this lock.
    { waits: 'its check-ins', hold: 'update' },
    // The foreign keys pass this one; the status update after them waits.
    { waits: 'its status update', hold: 'no key update' },
  ] as const)('both land when $waits must wait', async ({ hold }) => {
    await seedDay()

    const { answers, refused } = await race(
      { id: MIDDLE, hold },
      () => saveDay(DESCENDING),
      () => editInBulk(ASCENDING),
    )

    expect(refused).toEqual([])
    expect(answers).toEqual([SAVED, { data: expect.anything() }])
    expect(await savedDay()).toEqual(dayRows(EDITED))
  })
})

async function seedSeries(title: string, weekday: number): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'weekly',
    weekdays: [weekday],
    startMinutes: 9 * 60,
    durationMin: 30,
    timeZone: 'Europe/Berlin',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

describe('an Undo of a merge against a bulk edit of its events', () => {
  it('both land', async () => {
    const push = await seedSeries('Push', MONDAY)
    const pull = await seedSeries('Pull', TUESDAY)
    // The later the session, the lower its id: a scan by place or by start
    // meets the ids from the last to the first.
    const upcoming = await db
      .select({ id: events.id })
      .from(events)
      .where(and(eq(events.seriesId, push), gt(events.startAt, new Date())))
      .orderBy(asc(events.startAt))
    const ids = upcoming.map((_, index) => eventId(upcoming.length - index))
    for (const [index, { id }] of upcoming.entries()) {
      await db.update(events).set({ id: ids[index]! }).where(eq(events.id, id))
    }
    const merge = await mergeSeriesFor(OWNER, { seriesIds: [push, pull], title: 'Gym' })
    if (!('data' in merge)) throw new Error(`the merge was refused: ${JSON.stringify(merge)}`)
    const { mergeId } = merge.data

    const { answers, refused } = await race(
      { id: MIDDLE, hold: 'update' },
      () => undoSeriesMergeFor(OWNER, { mergeId }),
      () => editInBulk(ASCENDING),
    )

    expect(refused).toEqual([])
    expect(answers).toEqual([{ data: { seriesIds: [push, pull] } }, { data: expect.anything() }])
    expect(
      await db
        .select({ id: events.id, seriesId: events.seriesId, color: events.color })
        .from(events)
        .where(inArray(events.id, ASCENDING))
        .orderBy(asc(events.id)),
    ).toEqual(ASCENDING.map((id) => ({ id, seriesId: push, color: EDITED })))
  })
})
