import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Every series write stamps `updated_at` monotonically (#473) against a real
// Postgres (docs/agents/series-and-habits.md, "The sweep's write is
// conditional on the row it read"). The sweep's guard (#386) compares
// `updated_at` to the millisecond, so a write that stores the stamp the row
// already holds, or an earlier one, is a change the guard never sees. Here the
// app's clock is frozen and the row's stamp stands ahead of every clock: each
// write must still move it on, by the least step the guard sees. Only
// `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { generateEvents, generateEventsForSeries } from '@/server/generation'
import { SERIES_STAMP } from '@/server/series-stamp'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '47300000-0000-4000-8000-000000000473'
const MINUTES_PER_HOUR = 60
const START_HOUR = 6
const NEW_START_HOUR = 7
const DURATION_MIN = 30
const MS_PER_HOUR = 60 * 60 * 1000
/** The least step the sweep's millisecond guard sees. */
const STEP_MS = 1
const REMINDER_LEAD_MIN = 10
/** A series edit's carry of `fixed` or the reminder to the occurrences. */
const OCCURRENCES_UPDATE = 'update "events"'
/** UTC+14 all year: a naive `now()` here lands fourteen hours ahead of UTC. */
const FAR_EAST_ZONE = 'Pacific/Kiritimati'

type StoredSeries = (typeof eventSeries)['$inferSelect']

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-stamp@example.test', name: 'Owner', username: 'pg_stamp' })
})

beforeEach(() => {
  // The app's clock stands still; Postgres's does not, and the driver's timers run.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date())
})

afterEach(async () => {
  vi.useRealTimers()
  restoreFetch()
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

/** A daily 06:00 UTC series never generated. */
async function seedSeries(): Promise<string> {
  const [series] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Morning run',
      freq: 'daily',
      startMinutes: START_HOUR * MINUTES_PER_HOUR,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
    })
    .returning({ id: eventSeries.id })
  return series!.id
}

async function seriesOf(seriesId: string): Promise<StoredSeries> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  return row!
}

/**
 * Stamps the row an hour ahead of every clock, as a write in the same
 * millisecond, or one pushed a step ahead (#456), leaves it to the next.
 */
async function stampAhead(seriesId: string): Promise<Date> {
  const ahead = new Date(Date.now() + MS_PER_HOUR)
  await db.update(eventSeries).set({ updatedAt: ahead }).where(eq(eventSeries.id, seriesId))
  return ahead
}

function after(stamp: Date, steps = 1): Date {
  return new Date(stamp.getTime() + steps * STEP_MS)
}

describe('two writes on a frozen clock', () => {
  it('stamp distinct, increasing times through the app’s own edit', async () => {
    const id = await seedSeries()

    const first = await updateSeriesFor(OWNER, { id, title: 'Morning jog' })
    const second = await updateSeriesFor(OWNER, { id, title: 'Morning run' })

    if (!('data' in first) || !('data' in second)) throw new Error('an edit was refused')
    expect(second.data.updatedAt.getTime()).toBeGreaterThan(first.data.updatedAt.getTime())
    expect((await seriesOf(id)).updatedAt).toEqual(second.data.updatedAt)
  })

  it('stamp distinct, increasing times in one transaction, where Postgres’s clock stands still', async () => {
    const id = await seedSeries()
    const write = (title: string) =>
      db
        .update(eventSeries)
        .set({ title, updatedAt: SERIES_STAMP })
        .where(eq(eventSeries.id, id))
        .returning({ updatedAt: eventSeries.updatedAt })

    const [[first], [second]] = await db.batch([write('Morning jog'), write('Morning run')])

    expect(second!.updatedAt).toEqual(after(first!.updatedAt))
  })

  it('stamps the database’s clock, in UTC as the column holds it, when the row is behind it', async () => {
    const id = await seedSeries()
    const behind = new Date(Date.now() - MS_PER_HOUR)
    await db.update(eventSeries).set({ updatedAt: behind }).where(eq(eventSeries.id, id))

    await updateSeriesFor(OWNER, { id, title: 'Morning jog' })

    // Postgres's clock and the frozen one are the same machine's, a moment apart.
    const stamped = (await seriesOf(id)).updatedAt.getTime()
    expect(Math.abs(stamped - Date.now())).toBeLessThan(MS_PER_HOUR / 2)
  })
})

describe('an insert under a session time zone other than UTC (#545)', () => {
  it('stamps created_at and updated_at with the database’s clock in UTC, as the columns hold them', async () => {
    // SET LOCAL lasts for the batch's one transaction, so the insert runs in the zone.
    const [, session, [series]] = await db.batch([
      db.execute(sql.raw(`set local time zone '${FAR_EAST_ZONE}'`)),
      db.execute<{ zone: string }>(sql`select current_setting('TimeZone') as zone`),
      db
        .insert(eventSeries)
        .values({
          userId: OWNER,
          title: 'Morning run',
          freq: 'daily',
          startMinutes: START_HOUR * MINUTES_PER_HOUR,
          durationMin: DURATION_MIN,
          timeZone: 'UTC',
        })
        .returning({ createdAt: eventSeries.createdAt, updatedAt: eventSeries.updatedAt }),
    ])

    expect(session.rows).toEqual([{ zone: FAR_EAST_ZONE }])
    // Postgres's clock and the frozen one are the same machine's, a moment apart.
    expect(Math.abs(series!.createdAt.getTime() - Date.now())).toBeLessThan(MS_PER_HOUR / 2)
    expect(series!.updatedAt).toEqual(series!.createdAt)
  })
})

describe('every series write moves a stamp that stands ahead of the clock', () => {
  it('a fill-field edit', async () => {
    const id = await seedSeries()
    const ahead = await stampAhead(id)

    const result = await updateSeriesFor(OWNER, { id, title: 'Morning jog' })

    expect(result).toEqual({ data: expect.objectContaining({ updatedAt: after(ahead) }) })
    expect((await seriesOf(id)).updatedAt).toEqual(after(ahead))
  })

  it('a rule edit, in its one batch', async () => {
    const id = await seedSeries()
    const ahead = await stampAhead(id)

    const result = await updateSeriesFor(OWNER, {
      id,
      startMinutes: NEW_START_HOUR * MINUTES_PER_HOUR,
    })

    expect(result).toEqual({ data: expect.objectContaining({ updatedAt: after(ahead) }) })
    expect((await seriesOf(id)).updatedAt).toEqual(after(ahead))
  })

  it('the revert after a failed carry, a step past the write it undoes (#456)', async () => {
    const id = await seedSeries()
    const ahead = await stampAhead(id)
    let written: StoredSeries | undefined
    const carry = justBefore(OCCURRENCES_UPDATE, async () => {
      written = await seriesOf(id)
      throw new Error('the carry to the occurrences failed')
    })

    const result = await updateSeriesFor(OWNER, { id, remindMinutesBefore: REMINDER_LEAD_MIN })

    expect(result).toEqual({ error: expect.any(String) })
    expect(carry()).toBe(false)
    expect(written!.updatedAt).toEqual(after(ahead))
    const reverted = await seriesOf(id)
    expect(reverted.remindMinutesBefore).toBeNull()
    expect(reverted.updatedAt).toEqual(after(ahead, 2))
  })

  it('an "All in series" move (#446)', async () => {
    const id = await seedSeries()
    await generateEvents(OWNER)
    const ahead = await stampAhead(id)
    const [next] = await db
      .select({ id: events.id, startAt: events.startAt, endAt: events.endAt })
      .from(events)
      .where(and(eq(events.seriesId, id), gt(events.startAt, new Date())))
      .orderBy(asc(events.startAt))
      .limit(1)

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: next!.id,
      startAt: new Date(next!.startAt!.getTime() + MS_PER_HOUR).toISOString(),
      endAt: new Date(next!.endAt!.getTime() + MS_PER_HOUR).toISOString(),
    })

    expect(result).toEqual({ data: expect.anything() })
    expect((await seriesOf(id)).updatedAt).toEqual(after(ahead))
  })

  it('a create’s generation and its mark', async () => {
    const id = await seedSeries()
    const ahead = await stampAhead(id)

    const total = await generateEventsForSeries(await seriesOf(id), new Date())

    expect(total).toBeGreaterThan(0)
    expect((await seriesOf(id)).updatedAt).toEqual(after(ahead))
  })

  it('a sweep’s guarded claim that inserts occurrences (#386)', async () => {
    const id = await seedSeries()
    const ahead = await stampAhead(id)

    const total = await generateEvents(OWNER)

    expect(total).toBeGreaterThan(0)
    expect((await seriesOf(id)).updatedAt).toEqual(after(ahead))
  })
})
