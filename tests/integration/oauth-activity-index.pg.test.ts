import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// Connected apps reads the last CONNECTION_ACTIVITY_LIMIT audit rows of each
// live grant, and its cost must not grow with the log (#337). One user has a
// busy connection with thousands of rows and a quiet one with a few older than
// all of those, which a walk of the user's log by time reaches last; another
// user has the same. The read's
// own statement (captured as the driver sends it, with its parameters) is run
// again under EXPLAIN ANALYZE, which must show the log read by
// (grant_id, created_at), stopping at the limit in each grant.

vi.mock('server-only', () => ({}))

import { neon } from '@neondatabase/serverless'
import { sql } from 'drizzle-orm'
import { db } from '@/db'
import { oauthClients, users } from '@/db/schema'
import { CONNECTION_ACTIVITY_LIMIT, listConnections } from '@/server/oauth/store'
import { resetDatabase } from '../e2e/support/database'
import { restoreFetch, statementsOf } from './support/race'

const OWNER = '33700000-0000-4000-8000-000000000337'
const OTHER = '33800000-0000-4000-8000-000000000338'
const BUSY = 'dcr_pg-activity-busy'
const QUIET = 'dcr_pg-activity-quiet'
const CLIENTS = [BUSY, QUIET]
const BUSY_ROWS = 20_000
const QUIET_ROWS = 10
/** The incremental sort reads one row past the limit to close the last created_at. */
const ROWS_PAST_LIMIT = 1

interface PlanNode {
  readonly 'Node Type': string
  readonly 'Relation Name'?: string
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

/** The activity read's statement and parameters, as the Neon driver sends them. */
async function captureActivityRead(): Promise<SentQuery> {
  const send = globalThis.fetch
  let sent: SentQuery | undefined
  globalThis.fetch = async (input, init) => {
    const [statement] = statementsOf(init)
    if (statement?.includes('FROM mcp_audit_log') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { query: string; params?: unknown[] }
      sent = { query: body.query, params: body.params ?? [] }
    }
    return send(input, init)
  }
  await listConnections(OWNER)
  restoreFetch()
  if (!sent) throw new Error('listConnections sent no audit log read')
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
  await db.insert(users).values([
    { id: OWNER, email: 'pg-activity-owner@example.test' },
    { id: OTHER, email: 'pg-activity-other@example.test' },
  ])
  await db.insert(oauthClients).values(
    CLIENTS.map((id) => ({
      id,
      kind: 'dcr' as const,
      clientName: 'PG activity client',
      redirectUris: ['https://client.example.test/cb'],
    })),
  )
  await db.execute(sql`
    INSERT INTO oauth_grants (user_id, client_id, client_name_snapshot, redirect_host, scopes)
    SELECT u.id, c.id, c.client_name, 'client.example.test', '["cybond.read"]'::jsonb
    FROM users u CROSS JOIN oauth_clients c`)
  // Minutes ago: the busy connection's 1 to BUSY_ROWS, the quiet one's after them.
  await db.execute(sql`
    INSERT INTO mcp_audit_log (user_id, grant_id, client_name, tool, action, outcome, created_at)
    SELECT g.user_id, g.id, 'PG activity client', 'update_event', 'event.update', 'ok',
      now() - n * interval '1 minute'
    FROM generate_series(1, ${BUSY_ROWS + QUIET_ROWS}::int) n
    JOIN oauth_grants g
      ON g.client_id = CASE WHEN n <= ${BUSY_ROWS}::int THEN ${BUSY} ELSE ${QUIET} END`)
  await db.execute(sql`ANALYZE mcp_audit_log`)
})

afterEach(() => {
  restoreFetch()
})

describe('the connected apps activity read on a long log (#337)', () => {
  it('still answers the newest rows of each grant, capped', async () => {
    const connections = await listConnections(OWNER)
    const counts = connections.map(({ activity }) => activity.length)
    expect(counts.sort((a, b) => a - b)).toEqual([QUIET_ROWS, CONNECTION_ACTIVITY_LIMIT])
  })

  it('reads the log by (grant_id, created_at) and stops at the limit', async () => {
    const plan = await explain(await captureActivityRead())
    const scans = nodesOf(plan).filter((node) => node['Relation Name'] === 'mcp_audit_log')
    expect(scans).toHaveLength(1)
    const scan = scans[0]!
    expect(scan['Index Name']).toBe('mcp_audit_grant_created_idx')
    expect(scan['Index Cond']).toContain('grant_id =')
    expect(scan['Actual Loops']).toBe(CLIENTS.length)
    const readPerGrant = (scan['Actual Rows'] ?? 0) + (scan['Rows Removed by Filter'] ?? 0)
    expect(readPerGrant).toBeLessThanOrEqual(CONNECTION_ACTIVITY_LIMIT + ROWS_PAST_LIMIT)
  })
})
