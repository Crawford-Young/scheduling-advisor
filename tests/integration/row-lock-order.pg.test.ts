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
import { deleteEvents, editEvents } from '@/server/actions/event-bulk'
import { type CheckInOptions, saveDayCheckInFor } from '@/server/core/check-ins'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import {
  mergeSeriesFor,
  SERIES_MERGE_UNDO_MOVED,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { resetDatabase } from '../e2e/support/database'
import { HOLD_STATEMENT, holdAfter, restoreFetch } from './support/race'

const OWNER = '57200000-0000-4000-8000-000000000058'
const MS_PER_HOUR = 3_600_000
const MONDAY = 1
const TUESDAY = 2
const POLL_MS = 20
const POLL_ATTEMPTS = 100
const BOTH = 2
/** Longer than any case: it ends when the case lets it go. */
const KEY_SHARE_SECONDS = 20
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

/**
 * Holds the key share on the first event that any write of its check-in takes,
 * until `release`. A status write goes on beside it, but leaves the old version
 * of the row in place next to its new one.
 */
async function holdKeyShare(): Promise<{ readonly release: () => Promise<void> }> {
  const holding = db
    .batch([
      db.select({ id: events.id }).from(events).where(eq(events.id, FIRST)).for('key share'),
      db.execute(sql`select pg_sleep(${KEY_SHARE_SECONDS})`),
    ])
    .then(
      () => 'slept to its end',
      () => 'cancelled',
    )
  const sleeping = sql`from pg_stat_activity where datname = current_database() and wait_event = 'PgSleep' and starts_with(query, 'select pg_sleep')`
  const asleep = async (): Promise<boolean> =>
    (await db.execute(sql`select 1 ${sleeping}`)).rows.length > 0
  await vi.waitUntil(asleep, { timeout: POLL_ATTEMPTS * POLL_MS, interval: POLL_MS })
  return {
    release: async () => {
      await db.execute(sql`select pg_cancel_backend(pid) ${sleeping}`)
      expect(await holding).toBe('cancelled')
    },
  }
}

/** The day's save, "did it" for each event, in the order given. */
const saveDay = (ids: readonly string[], rules: CheckInOptions = {}): Promise<unknown> =>
  saveDayCheckInFor(OWNER, { entries: ids.map((id) => ({ eventId: id, answer: 'did' })) }, rules)

const editInBulk = (ids: readonly string[]): Promise<unknown> =>
  editEvents({ ids, patch: { color: EDITED } })

/** Answers a deadlock instead of throwing it, so a case reads what both sides did. */
const deleteInBulk = (ids: readonly string[]): Promise<unknown> =>
  deleteEvents({ ids }).catch((error: unknown) => ({ threw: error }))

/** The event each check-in still names, null once its event is gone. */
async function checkedInEvents(): Promise<readonly (string | null)[]> {
  const rows = await db
    .select({ eventId: checkIns.eventId })
    .from(checkIns)
    .where(eq(checkIns.userId, OWNER))
    .orderBy(asc(checkIns.eventId))
  return rows.map((row) => row.eventId)
}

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

describe('two day saves behind a third one of the same events', () => {
  // The third's status write leaves two versions of the first event's row,
  // because a check-in's key share is on the old one. The two saves began before
  // it committed, so their status writes both start from the old version.
  it.each([
    { name: 'the app', rules: {} },
    { name: 'an unattended caller', rules: { unattended: true } },
  ])('all land, saved by $name', async ({ rules }) => {
    await seedDay()
    expect(await saveDay(ASCENDING)).toEqual(SAVED)
    const keyShare = await holdKeyShare()
    const { refused } = holdAfter('update "events"', () => true, BOTH)
    try {
      const third = db
        .update(events)
        .set({ status: 'completed' })
        .where(eq(events.id, FIRST))
        .then((rows) => rows)
      await untilWaiting(0)

      const saves = [saveDay(ASCENDING, rules), saveDay(ASCENDING, rules)]
      const [answers] = await Promise.all([Promise.all(saves), third])
      expect(answers).toEqual([SAVED, SAVED])
    } finally {
      await keyShare.release()
    }

    expect(refused).toEqual([])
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

describe('a day save against a bulk delete of its events', () => {
  // The save's upsert locks a check-in that is already there. The delete
  // reaches the same row after its events, to clear the event it names.
  it.each([
    {
      name: 'one event checked in before',
      saved: [FIRST],
      held: { id: MIDDLE, hold: 'update' },
    },
    {
      name: 'every event checked in before, and a check-in held',
      saved: ASCENDING,
      held: { id: MIDDLE, hold: 'update', checkIn: true },
    },
  ] as const)('the delete first, $name: the save is refused whole', async ({ saved, held }) => {
    await seedDay()
    expect(await saveDay(saved)).toEqual(SAVED)

    const { answers, refused } = await race(
      held,
      () => deleteInBulk(ASCENDING),
      () => saveDay(ASCENDING),
    )

    // The one refusal is the foreign key's: the save's events are gone.
    expect(refused).toEqual(['23503'])
    expect(answers).toEqual([
      { data: { count: ASCENDING.length } },
      { error: 'Failed to save check-in' },
    ])
    expect(await savedDay()).toEqual([])
    expect(await checkedInEvents()).toEqual(saved.map(() => null))
  })

  it.each([
    { name: 'all of them', deleted: ASCENDING, left: [] },
    { name: 'the first and the last', deleted: [FIRST, LAST], left: [MIDDLE] },
  ])('the save first, a delete of $name: both land', async ({ deleted, left }) => {
    await seedDay()
    expect(await saveDay([FIRST])).toEqual(SAVED)

    const { answers, refused } = await race(
      { id: MIDDLE, hold: 'update' },
      () => saveDay(ASCENDING),
      () => deleteInBulk(deleted),
    )

    expect(refused).toEqual([])
    expect(answers).toEqual([SAVED, { data: { count: deleted.length } }])
    expect(await checkedInEvents()).toEqual([...left, ...deleted.map(() => null)])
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

/** A daily series whose next three sessions are numbered from the last to the first. */
async function seedDaily(): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Stretch',
    freq: 'daily',
    startMinutes: 9 * 60,
    durationMin: 30,
    timeZone: 'Europe/Berlin',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const seriesId = created.data.id
  // The later the session, the lower its id: a scan by place or by start
  // meets the ids from the last to the first.
  const upcoming = await db
    .select()
    .from(events)
    .where(and(eq(events.seriesId, seriesId), gt(events.startAt, new Date())))
    .orderBy(asc(events.startAt))
    .limit(DESCENDING.length)
  for (const [index, row] of upcoming.entries()) {
    await db.delete(events).where(eq(events.id, row.id))
    await db.insert(events).values({ ...row, id: DESCENDING[index]! })
  }
  return seriesId
}

describe('a day save against a rule edit of its series', () => {
  const editRule = (seriesId: string) => (): Promise<unknown> =>
    updateSeriesFor(OWNER, { id: seriesId, durationMin: 45 })
  const EDITED_RULE = { data: expect.objectContaining({ durationMin: 45 }) }

  it('the save first: both land, and the edit keeps the sessions it answers', async () => {
    const seriesId = await seedDaily()

    const { answers, refused } = await race(
      { id: MIDDLE, hold: 'update' },
      () => saveDay(ASCENDING),
      editRule(seriesId),
    )

    expect(refused).toEqual([])
    expect(answers).toEqual([SAVED, EDITED_RULE])
    expect(await checkedInEvents()).toEqual(ASCENDING)
  })

  it('the edit first: it lands, and the save is refused whole', async () => {
    const seriesId = await seedDaily()

    const { answers, refused } = await race(
      { id: MIDDLE, hold: 'update' },
      editRule(seriesId),
      () => saveDay(ASCENDING),
    )

    // The one refusal is the foreign key's: the edit replaced the save's events.
    expect(refused).toEqual(['23503'])
    expect(answers).toEqual([EDITED_RULE, { error: 'Failed to save check-in' }])
    expect(await checkedInEvents()).toEqual([])
  })
})

interface Merged {
  readonly push: string
  readonly pull: string
  readonly mergeId: string
}

/** Push and Pull merged, Push's upcoming sessions numbered from the last to the first. */
async function seedMerged(): Promise<Merged> {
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
  return { push, pull, mergeId: merge.data.mergeId }
}

describe('an Undo of a merge against a bulk edit of its events', () => {
  it('both land', async () => {
    const { push, pull, mergeId } = await seedMerged()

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

describe('an Undo of a merge against a bulk delete of its events', () => {
  it('the Undo first: both land', async () => {
    const { push, pull, mergeId } = await seedMerged()
    expect(await saveDay([FIRST, LAST])).toEqual(SAVED)

    const { answers, refused } = await race(
      { id: MIDDLE, hold: 'update' },
      () => undoSeriesMergeFor(OWNER, { mergeId }),
      () => deleteInBulk(ASCENDING),
    )

    expect(refused).toEqual([])
    expect(answers).toEqual([
      { data: { seriesIds: [push, pull] } },
      { data: { count: ASCENDING.length } },
    ])
    expect(await checkedInEvents()).toEqual([null, null])
  })

  it('the delete first: it lands, and the Undo is refused by its guard', async () => {
    const { mergeId } = await seedMerged()
    expect(await saveDay([FIRST, LAST])).toEqual(SAVED)

    const { answers, refused } = await race(
      { id: MIDDLE, hold: 'update' },
      () => deleteInBulk(ASCENDING),
      () => undoSeriesMergeFor(OWNER, { mergeId }),
    )

    // Undo answers the same words when it loses a deadlock: this is its guard.
    expect(refused).toEqual(['22P02'])
    expect(answers).toEqual([
      { data: { count: ASCENDING.length } },
      { error: SERIES_MERGE_UNDO_MOVED },
    ])
    expect(await checkedInEvents()).toEqual([null, null])
  })
})
