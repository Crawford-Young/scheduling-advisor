import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A series create against a real Postgres (#375, docs/agents/testing-and-qa.md,
// "Postgres integration tests"). The series row, already marked through its
// generation, and its occurrences go to Neon as ONE `db.batch` (one
// transaction). A failure of the occurrences' INSERT (here a trigger that
// refuses it) must leave no series row behind, so nothing needs undoing and a
// killed function leaves all or nothing. Only `next/cache` and `server-only`
// are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { CREATE_FAILED, createSeriesFor } from '@/server/core/series'
import { executeRaw, resetDatabase } from '../e2e/support/database'
import { restoreFetch, statementsOf } from './support/race'

const OWNER = '37500000-0000-4000-8000-000000000375'
const MINUTES_PER_HOUR = 60
const START_HOUR = 6
const DURATION_MIN = 30
const REFUSED = 'series create refused by the test trigger'
const REFUSED_TITLE = 'Refused run'

/** The fetch every statement leaves through: the Neon driver's, sent on to the shim. */
const send = globalThis.fetch

afterEach(async () => {
  restoreFetch()
  await executeRaw('DROP TRIGGER IF EXISTS refuse_create ON events')
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-create@example.test', name: 'Owner', username: 'pg_create' })
  await executeRaw(
    `CREATE FUNCTION refuse_create() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION '${REFUSED}'; END $$`,
  )
})

/** The first two words of each statement in every batch request sent from now on. */
function recordBatches(): string[][] {
  const batches: string[][] = []
  globalThis.fetch = async (input, init) => {
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as object) : {}
    if ('queries' in body) {
      batches.push(statementsOf(init).map((sql) => sql.split(' ').slice(0, 2).join(' ')))
    }
    return send(input, init)
  }
  return batches
}

function dailyRun(title: string) {
  return createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: START_HOUR * MINUTES_PER_HOUR,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
  })
}

async function ownersSeries() {
  return db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
}

async function ownersEvents() {
  return db
    .select({ seriesId: events.seriesId, startAt: events.startAt })
    .from(events)
    .where(eq(events.userId, OWNER))
    .orderBy(asc(events.startAt))
}

describe('a series create is all or nothing (#375)', () => {
  it('a refused occurrences INSERT leaves no series row and no occurrence', async () => {
    await executeRaw(
      `CREATE TRIGGER refuse_create BEFORE INSERT ON events FOR EACH ROW WHEN (NEW.title = '${REFUSED_TITLE}') EXECUTE FUNCTION refuse_create()`,
    )
    const batches = recordBatches()

    const result = await dailyRun(REFUSED_TITLE)

    expect(result).toEqual({ error: CREATE_FAILED })
    expect(await ownersSeries()).toEqual([])
    expect(await ownersEvents()).toEqual([])
    // One request: the series row, then the INSERT that was refused.
    expect(batches).toEqual([['insert into', 'insert into']])
  })

  it('applies fully: the row marked through its last occurrence, and every occurrence', async () => {
    const batches = recordBatches()

    const result = await dailyRun('Morning run')

    if (!('data' in result)) throw new Error('the series was not created')
    expect(batches).toEqual([['insert into', 'insert into']])
    const [row] = await ownersSeries()
    expect(row!.id).toBe(result.data.id)
    const occurrences = await ownersEvents()
    expect(occurrences.length).toBeGreaterThan(1)
    for (const occurrence of occurrences) expect(occurrence.seriesId).toBe(row!.id)
    // The mark stored in the same INSERT covers the last occurrence.
    expect(row!.generatedThrough!.getTime()).toBeGreaterThanOrEqual(
      occurrences.at(-1)!.startAt!.getTime(),
    )
  })
})
