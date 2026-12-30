import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// Migration 0069 on a real Postgres: it can run again, gives up on a lock it
// cannot get, and leaves stored rows as they were. And the plans of the reads
// that look for a session by the start it has or the one it was moved from:
// among ten thousand events they must come from indexes on both, never from a
// walk over the person's whole calendar.

vi.mock('server-only', () => ({}))

import { neon } from '@neondatabase/serverless'
import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { generateEvents, planSeriesGeneration } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/migrations'
import { restoreFetch, statementsOf } from './support/race'

const OWNER = '69000000-0000-4000-8000-000000000001'
const OTHER = '69000000-0000-4000-8000-000000000002'
const SERIES = '69000000-0000-4000-8000-000000000003'
const STATEMENTS = migrationStatements('0069_moved_session_index')
const INDEX = 'events_user_moved_from_idx'
const START_INDEX = 'events_user_start_idx'
/** One every four hours, most of them past. */
const EVENTS_PER_PERSON = 10_000
const HOURS_APART = 4
const AHEAD = 500
/** One in this many was moved, by a day. */
const MOVED_EVERY = 50
/** Longer than the migration waits for a lock. */
const BLOCKING_SECONDS = 8
const LOCK_NOT_AVAILABLE = '55P03'

interface PlanNode {
  readonly 'Node Type': string
  readonly 'Relation Name'?: string
  readonly 'Index Name'?: string
  readonly Plans?: readonly PlanNode[]
}

interface SentQuery {
  readonly query: string
  readonly params: readonly unknown[]
}

const nodesOf = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodesOf)]

/** The statements of `run` that look for a moved session, as the Neon driver sends them. */
async function captureMovedReads(run: () => Promise<unknown>): Promise<readonly SentQuery[]> {
  const send = globalThis.fetch
  const sent: SentQuery[] = []
  globalThis.fetch = async (input, init) => {
    const [statement] = statementsOf(init)
    if (statement?.includes('"events"."moved_from_at" >=') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { query: string; params?: unknown[] }
      sent.push({ query: body.query, params: body.params ?? [] })
    }
    return send(input, init)
  }
  await run()
  return sent
}

async function explain({ query, params }: SentQuery): Promise<PlanNode> {
  const client = neon(process.env.DATABASE_URL!)
  const rows = (await client.query(`EXPLAIN (FORMAT JSON) ${query}`, [...params])) as Array<
    Record<string, unknown>
  >
  const raw = rows[0]?.['QUERY PLAN']
  const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>
  return parsed[0]!.Plan
}

/** The indexes a plan reads `events` through; it must have no walk over the table. */
async function indexesOf(query: SentQuery): Promise<readonly string[]> {
  const nodes = nodesOf(await explain(query))
  const walks = nodes.filter((node) => node['Node Type'] === 'Seq Scan')
  expect(walks.filter((node) => node['Relation Name'] === 'events')).toEqual([])
  return nodes.flatMap((node) => node['Index Name'] ?? []).filter((name) => /^events_/.test(name))
}

const found = async (): Promise<unknown> =>
  (
    await db.execute(sql`
      SELECT
        (SELECT count(*)::int FROM pg_indexes WHERE indexname = ${INDEX}) AS index,
        (SELECT count(*)::int FROM information_schema.columns
          WHERE table_name = 'event_series' AND column_name = 'was_imported') AS column`)
  ).rows[0]

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'owner-69@example.test', name: 'Owner' },
    { id: OTHER, email: 'other-69@example.test', name: 'Other' },
  ])
  await db.insert(eventSeries).values({
    id: SERIES,
    userId: OWNER,
    title: 'Class',
    freq: 'weekly',
    weekdays: [2],
    startMinutes: 540,
    durationMin: 60,
    timeZone: 'UTC',
  })
  for (const userId of [OWNER, OTHER]) {
    await db.execute(sql`
      insert into events (user_id, series_id, title, start_at, end_at, moved_from_at)
      select ${userId}, case when ${userId} = ${OWNER} then ${SERIES}::uuid end, 'Class', at,
             at + interval '1 hour',
             case when g % ${MOVED_EVERY} = 0 then at - interval '1 day' end
      from generate_series(1, ${EVENTS_PER_PERSON}) as g,
           lateral (select now() + (${AHEAD} - g) * ${HOURS_APART} * interval '1 hour' as at) as start`)
  }
  await db.execute(sql`analyze events`)
})

afterEach(restoreFetch)

describe('among ten thousand events', () => {
  it('the fill finds the sessions of its window through the two start indexes', async () => {
    const [read, ...others] = await captureMovedReads(() => generateEvents(OWNER))

    expect(others).toEqual([])
    expect([...(await indexesOf(read!))].sort()).toEqual([INDEX, START_INDEX].sort())
  })

  it('a rule edit finds the sessions of the day under way through it too', async () => {
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, SERIES))
    const now = new Date()
    const options = { skipStartedDay: true, sharingChoices: [] }
    const reads = await captureMovedReads(() =>
      planSeriesGeneration(series!, now, undefined, options),
    )

    const started = reads.find(({ query }) => query.includes('"events"."end_at" >='))
    expect(await indexesOf(started!)).toContain(INDEX)
  })
})

describe('migration 0069', () => {
  it('puts the index and the column back, and changes nothing when it runs again', async () => {
    await db.execute(sql`DROP INDEX events_user_moved_from_idx`)
    await db.execute(sql`ALTER TABLE event_series DROP COLUMN was_imported`)
    expect(await found()).toEqual({ index: 0, column: 0 })

    await runStatements(STATEMENTS)
    expect(await found()).toEqual({ index: 1, column: 1 })
    const own = db.select().from(eventSeries).where(eq(eventSeries.id, SERIES))
    expect(await own).toMatchObject([{ wasImported: false }])

    await db.update(eventSeries).set({ wasImported: true })
    await runStatements(STATEMENTS)
    expect(await found()).toEqual({ index: 1, column: 1 })
    expect(await own).toMatchObject([{ wasImported: true }])
    expect(await db.$count(events, eq(events.userId, OTHER))).toBe(EVENTS_PER_PERSON)
  })

  it.each([
    ['the column', 'event_series', { index: 0, column: 0 }],
    ['the index', 'events', { index: 0, column: 1 }],
  ])('gives up on a lock %s cannot get, and a new run adds the rest', async (_, table, left) => {
    await db.execute(sql`DROP INDEX events_user_moved_from_idx`)
    await db.execute(sql`ALTER TABLE event_series DROP COLUMN was_imported`)
    const blocker = db.batch([
      db.execute(sql.raw(`LOCK TABLE ${table} IN ROW EXCLUSIVE MODE`)),
      db.execute(sql.raw(`SELECT pg_sleep(${BLOCKING_SECONDS})`)),
    ])
    await expect
      .poll(async () => {
        const { rows } = await db.execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE wait_event = 'PgSleep'`,
        )
        return rows.length
      })
      .toBe(1)
    await expect(runStatements(STATEMENTS)).rejects.toMatchObject({
      cause: { code: LOCK_NOT_AVAILABLE },
    })
    expect(await found()).toEqual(left)
    await blocker
    await runStatements(STATEMENTS)
    expect(await found()).toEqual({ index: 1, column: 1 })
  })
})
