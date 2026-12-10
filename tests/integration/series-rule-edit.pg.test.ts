import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A series rule edit against a real Postgres (#295, docs/agents/testing-and-qa.md,
// "Postgres integration tests"). The rule, the DELETE of the upcoming
// occurrences, the rebuilt occurrences and the generation mark go to Neon as
// ONE `db.batch` (one transaction). A failure after the DELETE (here a trigger
// that refuses the rebuilt rows' INSERT) must leave the old occurrences and
// the old rule where they were. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { executeRaw, resetDatabase } from '../e2e/support/database'

const OWNER = '5a000000-0000-4000-8000-00000000005a'
const MINUTES_PER_HOUR = 60
const OLD_START_HOUR = 6
const NEW_START_HOUR = 7
const DURATION_MIN = 30
/** The upcoming occurrence the person fixed on its own: the third one. */
const FIXED_INDEX = 2
const ISO_DATE_LENGTH = 10
const REFUSED = 'rule edit refused by the test trigger'

/** The fetch every statement leaves through: the Neon driver's, sent on to the shim. */
const send = globalThis.fetch

afterEach(async () => {
  globalThis.fetch = send
  await executeRaw('DROP TRIGGER IF EXISTS refuse_rebuild ON events')
})

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-series@example.test', name: 'Owner', username: 'pg_series' })
  await executeRaw(
    `CREATE FUNCTION refuse_rebuild() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${REFUSED}'; END $$`,
  )
})

/** A daily 06:00 UTC series through the app's own create, with its third upcoming occurrence fixed. */
async function seedSeries(
  title: string,
): Promise<{ readonly id: string; readonly fixedId: string }> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: OLD_START_HOUR * MINUTES_PER_HOUR,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const id = created.data.id
  const fixed = (await upcomingOf(id))[FIXED_INDEX]!
  await db.update(events).set({ fixed: true }).where(eq(events.id, fixed.id))
  return { id, fixedId: fixed.id }
}

async function upcomingOf(seriesId: string) {
  return db
    .select({ id: events.id, startAt: events.startAt, fixed: events.fixed })
    .from(events)
    .where(
      and(
        eq(events.seriesId, seriesId),
        eq(events.status, 'pending'),
        gt(events.startAt, new Date()),
      ),
    )
    .orderBy(asc(events.startAt))
}

async function seriesRowOf(id: string) {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  return row!
}

/** The statements of every batch request the driver sends from now on. */
function recordBatches(): string[][] {
  const batches: string[][] = []
  globalThis.fetch = async (input, init) => {
    if (typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { queries?: { query: string }[] }
      if (Array.isArray(body.queries)) batches.push(body.queries.map((q) => q.query))
    }
    return send(input, init)
  }
  return batches
}

function utcDay(date: Date | null): string {
  return date!.toISOString().slice(0, ISO_DATE_LENGTH)
}

describe('a series rule edit is all or nothing (#295)', () => {
  it('a failure after the DELETE leaves the old rule and every old occurrence in place', async () => {
    const { id } = await seedSeries('Swim, refused edit')
    const rowBefore = await seriesRowOf(id)
    const before = await upcomingOf(id)
    expect(before.length).toBeGreaterThan(FIXED_INDEX + 1)
    await executeRaw(
      `CREATE TRIGGER refuse_rebuild BEFORE INSERT ON events FOR EACH ROW WHEN (NEW.series_id = '${id}') EXECUTE FUNCTION refuse_rebuild()`,
    )
    const batches = recordBatches()

    const result = await updateSeriesFor(OWNER, {
      id,
      startMinutes: NEW_START_HOUR * MINUTES_PER_HOUR,
    })

    expect(result).toEqual({ error: expect.stringContaining('Save again to retry') })
    // One request: the series row, then the DELETE, then the INSERT that was refused.
    expect(batches).toHaveLength(1)
    expect(batches[0]!.map((statement) => statement.split(' ').slice(0, 2).join(' '))).toEqual([
      'update "event_series"',
      'delete from',
      'insert into',
    ])
    expect(await upcomingOf(id)).toEqual(before)
    const rowAfter = await seriesRowOf(id)
    expect(rowAfter.startMinutes).toBe(OLD_START_HOUR * MINUTES_PER_HOUR)
    expect(rowAfter.generatedThrough).toEqual(rowBefore.generatedThrough)
    expect(rowAfter.updatedAt).toEqual(rowBefore.updatedAt)
  })

  it('applies fully: the new rule, its rows and mark, and the kept fixed occurrence alone on its day', async () => {
    const { id, fixedId } = await seedSeries('Swim, applied edit')
    const fixedBefore = (await upcomingOf(id)).find((row) => row.id === fixedId)!

    const result = await updateSeriesFor(OWNER, {
      id,
      startMinutes: NEW_START_HOUR * MINUTES_PER_HOUR,
    })

    expect(result).toHaveProperty('data')
    const after = await upcomingOf(id)
    expect(after).toContainEqual(fixedBefore)
    const rebuilt = after.filter((row) => row.id !== fixedId)
    expect(rebuilt.length).toBeGreaterThan(0)
    for (const row of rebuilt) {
      expect(row.fixed).toBe(false)
      expect(row.startAt!.getUTCHours()).toBe(NEW_START_HOUR)
      // The kept fixed occurrence's day gets no second one.
      expect(utcDay(row.startAt)).not.toBe(utcDay(fixedBefore.startAt))
    }
    const row = await seriesRowOf(id)
    expect(row.startMinutes).toBe(NEW_START_HOUR * MINUTES_PER_HOUR)
    // The mark stored in the same batch covers the last rebuilt row.
    expect(row.generatedThrough!.getTime()).toBeGreaterThanOrEqual(
      rebuilt.at(-1)!.startAt!.getTime(),
    )
  })
})
