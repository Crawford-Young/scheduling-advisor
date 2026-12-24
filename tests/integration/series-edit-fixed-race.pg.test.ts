import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// An "All in series" edit that refuses fixed rows (`unlessFixed`, the MCP
// tools' and Cy's option), against a row of the series fixed or unfixed while
// its batch runs. Each statement of a batch reads afresh, so its series row and
// its occurrences can answer the fixed condition differently: then nothing of
// the batch is left. A statement trigger holds the batch between two of its
// statements while another connection commits the change. Then the same edit
// whose event left the series after its read. Only `next/cache` and `server-only`
// are mocked. Invented fixtures only.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { asc, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { FIXED_EVENT_ERROR } from '@/lib/fixed-refusals'
import {
  NOT_FOUND,
  SERIES_EDIT_FAILED,
  updateSeriesOccurrencesFor,
} from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '44600000-0000-4000-8000-000000000446'
const MS_PER_DAY = 86_400_000
const MS_PER_HOUR = 3_600_000
const PAST_DAYS = -7
const POLL_MS = 20
const POLL_ATTEMPTS = 200

/** Holds every UPDATE of the series rows, one that matched none too. */
const AFTER_SERIES_ROW = sql`
  create trigger held after update on event_series
  for each statement execute function hold_batch()`
/** Holds an UPDATE of the events, in a transaction that wrote a series row. */
const AFTER_OCCURRENCES = sql`
  create trigger held after update on events
  for each statement execute function hold_edit()`

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-446@example.test', name: 'Owner', username: 'pg_446' })
  await db.execute(sql`
    create or replace function hold_batch() returns trigger language plpgsql as $$
    begin perform pg_sleep(0.5); return null; end $$`)
  await db.execute(sql`
    create or replace function hold_edit() returns trigger language plpgsql as $$
    begin
      if exists (select 1 from event_series where xmin = pg_current_xact_id()::xid) then
        perform pg_sleep(0.5);
      end if;
      return null;
    end $$`)
  return async () => {
    await db.execute(sql`drop function if exists hold_batch() cascade`)
    await db.execute(sql`drop function if exists hold_edit() cascade`)
  }
})

afterEach(async () => {
  restoreFetch()
  await db.execute(sql`drop trigger if exists held on event_series`)
  await db.execute(sql`drop trigger if exists held on events`)
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

/** Answers once the batch is held between two statements; throws when it never is. */
async function untilHeld(): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where wait_event = 'PgSleep'`,
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  throw new Error('the batch was never held')
}

interface Seeded {
  readonly seriesId: string
  readonly named: string
  readonly past: string
}

/** A public daily series with an upcoming session, and a past one that is `fixed` or not. */
async function seedSeries(fixed: boolean): Promise<Seeded> {
  const [series] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Walk',
      freq: 'daily',
      startMinutes: 540,
      durationMin: 60,
      visibility: 'public',
    })
    .returning()
  const session = async (days: number, isFixed: boolean): Promise<string> => {
    const startAt = new Date(Date.now() + days * MS_PER_DAY)
    const [row] = await db
      .insert(events)
      .values({
        userId: OWNER,
        seriesId: series!.id,
        title: 'Walk',
        startAt,
        endAt: new Date(startAt.getTime() + MS_PER_HOUR),
        visibility: 'public',
        fixed: isFixed,
      })
      .returning({ id: events.id })
    return row!.id
  }
  return {
    seriesId: series!.id,
    named: await session(1, false),
    past: await session(PAST_DAYS, fixed),
  }
}

async function rows(): Promise<unknown> {
  return {
    series: await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER)),
    events: await db.select().from(events).where(eq(events.userId, OWNER)).orderBy(asc(events.id)),
  }
}

describe('an "All in series" edit that refuses fixed rows, with one changed while it runs', () => {
  it.each([
    ['unfixed after the series row’s UPDATE refused', true, AFTER_SERIES_ROW],
    ['fixed after the series row’s UPDATE wrote', false, AFTER_SERIES_ROW],
    ['fixed after the occurrences’ UPDATE wrote', false, AFTER_OCCURRENCES],
  ])('a past session %s: nothing is written', async (_when, fixed, hold) => {
    const { named, past } = await seedSeries(fixed)
    await db.execute(hold)

    const saving = updateSeriesOccurrencesFor(
      OWNER,
      { eventId: named, fields: { title: 'Changed', visibility: 'private' } },
      { unlessFixed: true },
    )
    await untilHeld()
    await db.update(events).set({ fixed: !fixed }).where(eq(events.id, past))
    const before = await rows()

    expect(await saving).toEqual({ error: SERIES_EDIT_FAILED })
    expect(await rows()).toEqual(before)
  })

  // The series row was refused, and the one session a later statement wrote is
  // on a series merged into it: none of the series' own was left to write.
  it('a past session unfixed, the event deleted, one on a merged series: nothing is written', async () => {
    const { seriesId, named, past } = await seedSeries(true)
    const merged = await seedSeries(false)
    await db.delete(events).where(eq(events.id, merged.named))
    await db
      .update(eventSeries)
      .set({ mergedIntoId: seriesId })
      .where(eq(eventSeries.id, merged.seriesId))
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, past))
    await db.execute(AFTER_SERIES_ROW)

    const saving = updateSeriesOccurrencesFor(
      OWNER,
      { eventId: named, fields: { visibility: 'private' } },
      { unlessFixed: true },
    )
    await untilHeld()
    await db.batch([
      db.update(events).set({ fixed: false }).where(eq(events.id, past)),
      db.delete(events).where(eq(events.id, named)),
    ])
    const before = await rows()

    expect(await saving).toEqual({ error: SERIES_EDIT_FAILED })
    expect(await rows()).toEqual(before)
  })

  it('writes the series and every session when nothing changes', async () => {
    const { named } = await seedSeries(false)

    expect(
      await updateSeriesOccurrencesFor(
        OWNER,
        { eventId: named, fields: { title: 'Changed', visibility: 'private' } },
        { unlessFixed: true },
      ),
    ).toEqual({ data: { count: 1 } })

    const { series, events: sessions } = (await rows()) as Record<string, { visibility: string }[]>
    expect([...series!, ...sessions!].map(({ visibility }) => visibility)).toEqual([
      'private',
      'private',
      'private',
    ])
  })
})

describe('an "All in series" edit that refuses fixed rows, its event gone since the read', () => {
  const remove = (id: string) => () => db.delete(events).where(eq(events.id, id))
  const takeOut = (id: string) => () =>
    db.update(events).set({ seriesId: null }).where(eq(events.id, id))

  /** The event's own times, sent back: they change nothing, so only the sessions are written. */
  async function sameTimes(id: string): Promise<{ startAt: string; endAt: string }> {
    const [row] = await db.select().from(events).where(eq(events.id, id))
    return { startAt: row!.startAt!.toISOString(), endAt: row!.endAt!.toISOString() }
  }

  it.each([
    ['a new title', { title: 'Changed' }],
    // The past session would take the stricter level: that alone is not the edit.
    ['a stricter level', { title: 'Changed', visibility: 'private' }],
  ])('with %s and no session left to change, writes nothing', async (_what, fields) => {
    const { named, past } = await seedSeries(false)
    const [left] = await db.select().from(events).where(eq(events.id, past))
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
    const raced = justBefore('update "event_series"', remove(named))

    expect(
      await updateSeriesOccurrencesFor(OWNER, { eventId: named, fields }, { unlessFixed: true }),
    ).toEqual({ error: SERIES_EDIT_FAILED })

    expect(raced()).toBe(true)
    expect(await rows()).toEqual({ series: [series], events: [left] })
  })

  it.each([
    ['deleted', remove],
    ['taken out of its series', takeOut],
  ])('answers the same for one %s when only the sessions would be written', async (_how, go) => {
    const { named } = await seedSeries(false)
    const times = await sameTimes(named)
    let left: unknown
    const raced = justBefore('update "events"', async () => {
      await go(named)()
      left = await rows()
    })

    expect(
      await updateSeriesOccurrencesFor(OWNER, { eventId: named, ...times }, { unlessFixed: true }),
    ).toEqual({ error: SERIES_EDIT_FAILED })

    expect(raced()).toBe(true)
    expect(await rows()).toEqual(left)
  })

  it.each([
    ['only the sessions would be written', 'update "events"', {}],
    ['the series would be too', 'update "event_series"', { fields: { title: 'Changed' } }],
  ])('answers not found when the series is deleted as well: %s', async (_what, write, change) => {
    const { seriesId, named } = await seedSeries(false)
    const times = await sameTimes(named)
    const raced = justBefore(write, async () => {
      await db.delete(events).where(eq(events.seriesId, seriesId))
      await db.delete(eventSeries).where(eq(eventSeries.id, seriesId))
    })

    expect(
      await updateSeriesOccurrencesFor(
        OWNER,
        { eventId: named, ...times, ...change },
        { unlessFixed: true },
      ),
    ).toEqual({ error: NOT_FOUND })

    expect(raced()).toBe(true)
    expect(await rows()).toEqual({ series: [], events: [] })
  })

  it('still names a fixed session when only the sessions would be written', async () => {
    const { named } = await seedSeries(true)
    const before = await rows()

    expect(
      await updateSeriesOccurrencesFor(
        OWNER,
        { eventId: named, ...(await sameTimes(named)) },
        { unlessFixed: true },
      ),
    ).toEqual({ error: FIXED_EVENT_ERROR })
    expect(await rows()).toEqual(before)
  })

  it('changes the sessions still left', async () => {
    const { seriesId, named } = await seedSeries(false)
    const startAt = new Date(Date.now() + 2 * MS_PER_DAY)
    const [later] = await db
      .insert(events)
      .values({
        userId: OWNER,
        seriesId,
        title: 'Walk',
        startAt,
        endAt: new Date(startAt.getTime() + MS_PER_HOUR),
      })
      .returning({ id: events.id })
    const raced = justBefore('update "event_series"', remove(named))

    expect(
      await updateSeriesOccurrencesFor(
        OWNER,
        { eventId: named, fields: { title: 'Changed' } },
        { unlessFixed: true },
      ),
    ).toEqual({ data: { count: 1 } })

    expect(raced()).toBe(true)
    const [row] = await db.select().from(events).where(eq(events.id, later!.id))
    expect(row!.title).toBe('Changed')
  })
})
