import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A series create against a real Postgres (#375, docs/agents/testing-and-qa.md,
// "Postgres integration tests"). The series row, already marked through its
// generation, and its occurrences go to Neon as ONE `db.batch` (one
// transaction). A failure of the occurrences' INSERT (here a trigger that
// refuses it) must leave no series row behind, so nothing needs undoing and a
// killed function leaves all or nothing. Only `next/cache` and `server-only`
// are mocked. A create named by the client's id is safe to retry after
// neon-http lost the batch's reply (#646): the retry leaves one series.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { CREATE_FAILED, CREATE_UNCONFIRMED, createSeriesFor } from '@/server/core/series'
import { executeRaw, resetDatabase } from '../e2e/support/database'
import { restoreFetch, statementsOf } from './support/race'

const OWNER = '37500000-0000-4000-8000-000000000375'
const OTHER = '64600000-0000-4000-8000-000000000646'
/** The id the client minted for the dialog, sent again on its retry (#646). */
const CLIENT_ID = '646e8400-e29b-41d4-a716-446655440646'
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
  for (const userId of [OWNER, OTHER]) {
    await db.delete(events).where(eq(events.userId, userId))
    await db.delete(eventSeries).where(eq(eventSeries.userId, userId))
  }
})

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-create@example.test', name: 'Owner', username: 'pg_create' },
    { id: OTHER, email: 'pg-create-2@example.test', name: 'Other', username: 'pg_create_2' },
  ])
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

function dailyRun(
  title: string,
  named: { userId?: string; id?: string } = {},
  fields: Record<string, unknown> = {},
) {
  return createSeriesFor(named.userId ?? OWNER, {
    ...fields,
    ...(named.id === undefined ? {} : { id: named.id }),
    title,
    freq: 'daily',
    startMinutes: START_HOUR * MINUTES_PER_HOUR,
    durationMin: DURATION_MIN,
    timeZone: 'UTC',
  })
}

async function ownersSeries(userId = OWNER) {
  return db.select().from(eventSeries).where(eq(eventSeries.userId, userId))
}

async function ownersEvents(userId = OWNER) {
  return db
    .select({ seriesId: events.seriesId, startAt: events.startAt })
    .from(events)
    .where(eq(events.userId, userId))
    .orderBy(asc(events.startAt))
}

/**
 * From the next batch on, each request still reaches Postgres and runs there,
 * and then its reply is lost, as when neon-http's connection drops after the
 * commit: the batch's alone (`only: 'batch'`), or the batch's and every one after it.
 */
function loseReplies(only?: 'batch'): void {
  let lost = false
  globalThis.fetch = async (input, init) => {
    const reply = await send(input, init)
    const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as object) : {}
    const batch = 'queries' in body
    if (!batch && (only === 'batch' || !lost)) return reply
    lost = true
    throw new TypeError('fetch failed')
  }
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

describe('a series create is safe to retry after a lost reply (#646)', () => {
  it('a retry after a committed batch whose reply was lost leaves one series', async () => {
    loseReplies()
    // The batch committed; its answer and the read after it were lost, so
    // nothing is known: no answer, never "could not create".
    await expect(dailyRun('Morning run', { id: CLIENT_ID })).rejects.toThrow(CREATE_UNCONFIRMED)
    restoreFetch()

    expect((await ownersSeries()).map((row) => row.id)).toEqual([CLIENT_ID])
    const generated = await ownersEvents()
    expect(generated.length).toBeGreaterThan(1)

    const retried = await dailyRun('Morning run', { id: CLIENT_ID })

    if (!('data' in retried)) throw new Error('the retry did not answer the series')
    expect(retried.data.id).toBe(CLIENT_ID)
    expect((await ownersSeries()).map((row) => row.id)).toEqual([CLIENT_ID])
    // Not one occurrence more: the retry's batch rolled back whole.
    expect(await ownersEvents()).toEqual(generated)
  })

  it('a retry heals when the form names a field of an extra time as absent', async () => {
    // A server action carries an `undefined` key through; the stored JSON drops it.
    const slot = { slot: 1, startMinutes: 1200, durationMin: DURATION_MIN, title: undefined }
    const fields = { slots: [slot] }
    loseReplies()
    await expect(dailyRun('Morning run', { id: CLIENT_ID }, fields)).rejects.toThrow()
    restoreFetch()

    const retried = await dailyRun('Morning run', { id: CLIENT_ID }, fields)

    if (!('data' in retried)) throw new Error('the retry did not answer the series')
    expect(retried.data.id).toBe(CLIENT_ID)
  })

  it('a lost batch reply is answered by the stored row on the same request', async () => {
    loseReplies('batch')

    const result = await dailyRun('Morning run', { id: CLIENT_ID })

    if (!('data' in result)) throw new Error('the series was not answered')
    expect(result.data.id).toBe(CLIENT_ID)
    expect(await ownersSeries()).toHaveLength(1)
  })

  it('another user’s create under that id stores nothing and reads nothing', async () => {
    await dailyRun('Morning run', { id: CLIENT_ID })
    const before = await ownersEvents()

    const result = await dailyRun('Morning run', { userId: OTHER, id: CLIENT_ID })

    expect(result).toEqual({ error: CREATE_FAILED })
    expect(await ownersSeries(OTHER)).toEqual([])
    expect(await ownersEvents(OTHER)).toEqual([])
    expect((await ownersSeries()).map((row) => row.userId)).toEqual([OWNER])
    expect(await ownersEvents()).toEqual(before)
  })

  it('a create of another shape under an id already used fails and adds nothing', async () => {
    await dailyRun('Morning run', { id: CLIENT_ID })
    const before = await ownersEvents()

    const result = await dailyRun('Evening run', { id: CLIENT_ID })

    expect(result).toEqual({ error: CREATE_FAILED })
    expect((await ownersSeries()).map((row) => row.title)).toEqual(['Morning run'])
    expect(await ownersEvents()).toEqual(before)
  })
})
