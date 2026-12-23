import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// The Events table's next-start read must not grow with a series' history
// (#208). `getEventTable` orders running series by each one's next occurrence,
// a `min(start_at)` subquery per series over that user's events of it. Here
// two users each hold many series with long histories on both sides of now;
// the read's own statement (captured as the driver sends it, with its
// parameters) is run again under EXPLAIN ANALYZE, which must show every
// per-series scan of events served by the (user_id, series_id, start_at) index
// from 0046 and reading at most one row each time it runs.

vi.mock('server-only', () => ({}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { neon } from '@neondatabase/serverless'
import { sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { users } from '@/db/schema'
import { DEFAULT_EVENTS_VIEW } from '@/lib/events-view'
import { getEventTable } from '@/server/queries/event-table'
import { resetDatabase } from '../e2e/support/database'
import { restoreFetch, statementsOf } from './support/race'

const OWNER = '20800000-0000-4000-8000-0000000000e1'
const OTHER = '20800000-0000-4000-8000-0000000000e2'
const NOW = new Date('2030-03-12T12:00:00.000Z')
const SERIES_PER_USER = 60
/** Occurrences of each series, one a day, half before now and half after. */
const OCCURRENCES = 200
const START_MINUTES = 420
const DURATION_MIN = 30
const INDEX = 'events_user_series_start_idx'

interface PlanNode {
  readonly 'Node Type': string
  readonly 'Relation Name'?: string
  readonly Alias?: string
  readonly 'Index Name'?: string
  readonly 'Index Cond'?: string
  readonly 'Actual Rows'?: number
  readonly 'Actual Loops'?: number
  readonly 'Rows Removed by Filter'?: number
  readonly Plans?: readonly PlanNode[]
}

interface SentQuery {
  readonly query: string
  readonly params: readonly unknown[]
}

/** Every node of a plan tree, depth first. */
function nodesOf(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(nodesOf)]
}

/** The running-series read's statement and parameters, as the Neon driver sends them. */
async function captureRecurringRead(): Promise<SentQuery> {
  const send = globalThis.fetch
  let sent: SentQuery | undefined
  globalThis.fetch = async (input, init) => {
    const [statement] = statementsOf(init)
    if (statement?.includes('min("e"."start_at")') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { query: string; params?: unknown[] }
      sent = { query: body.query, params: body.params ?? [] }
    }
    return send(input, init)
  }
  await getEventTable(DEFAULT_EVENTS_VIEW, NOW, 'UTC')
  restoreFetch()
  if (!sent) throw new Error('the running-series read sent no statement')
  return sent
}

/** EXPLAIN ANALYZE of one statement with its parameters: the plan's root node. */
async function explain({ query, params }: SentQuery): Promise<PlanNode> {
  const client = neon(process.env.DATABASE_URL!)
  const rows = (await client.query(`EXPLAIN (ANALYZE, FORMAT JSON) ${query}`, [
    ...params,
  ])) as Array<Record<string, unknown>>
  const raw = rows[0]?.['QUERY PLAN']
  const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>
  return parsed[0]!.Plan
}

beforeAll(async () => {
  await resetDatabase()
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  await db.insert(users).values([
    { id: OWNER, email: 'table-owner-208@example.test', name: 'Owner' },
    { id: OTHER, email: 'table-other-208@example.test', name: 'Other' },
  ])
  for (const userId of [OWNER, OTHER]) {
    await db.execute(sql`
      insert into event_series (user_id, title, freq, start_minutes, duration_min, time_zone)
      select ${userId}, 'Series ' || g, 'daily', ${START_MINUTES}, ${DURATION_MIN}, 'UTC'
      from generate_series(1, ${SERIES_PER_USER}) as g`)
    await db.execute(sql`
      insert into events (user_id, series_id, title, start_at, end_at)
      select s.user_id, s.id, s.title,
             ${NOW.toISOString()}::timestamptz + (g - ${OCCURRENCES / 2}) * interval '1 day',
             ${NOW.toISOString()}::timestamptz + (g - ${OCCURRENCES / 2}) * interval '1 day'
               + ${DURATION_MIN} * interval '1 minute'
      from event_series as s, generate_series(1, ${OCCURRENCES}) as g
      where s.user_id = ${userId}`)
  }
  await db.execute(sql`analyze events`)
  await db.execute(sql`analyze event_series`)
})

afterEach(() => {
  restoreFetch()
})

describe('the Events table next-start read on long series histories (#208)', () => {
  it('still lists the running series', async () => {
    const table = await getEventTable(DEFAULT_EVENTS_VIEW, NOW, 'UTC')
    expect(table.recurring.count).toBe(SERIES_PER_USER)
  })

  it('reads each series occurrences through (user_id, series_id, start_at), one row a run', async () => {
    const plan = await explain(await captureRecurringRead())
    const scans = nodesOf(plan).filter(
      (node) => node['Relation Name'] === 'events' && node.Alias === 'e',
    )
    expect(scans.length).toBeGreaterThan(0)
    for (const scan of scans) {
      expect(scan['Index Name']).toBe(INDEX)
      // Keyed on each series of the listed series' family, its own included
      // (cybond-specs#57): Postgres names the family's rows `family_N`.
      expect(scan['Index Cond']).toMatch(/series_id = family_\d+\.id/)
      expect(scan['Index Cond']).toContain('user_id =')
      const loops = scan['Actual Loops'] ?? 0
      const read = ((scan['Actual Rows'] ?? 0) + (scan['Rows Removed by Filter'] ?? 0)) * loops
      expect(read).toBeLessThanOrEqual(loops)
    }
    const nextStart = scans.find((scan) => scan['Index Cond']?.includes('start_at >'))
    expect(nextStart?.['Actual Loops']).toBeGreaterThan(0)
  })
})
