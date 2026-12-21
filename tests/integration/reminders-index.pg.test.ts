import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// The due reminder read's cost must not grow with a user's history (#657).
// `getDueReminders` bounds `start_at` only from above, so an index led by
// (user_id, start_at) walks every past row before `end_at > now` drops it.
// Here one user holds thousands of ended rows that pass every other condition
// of the read; the read's own statement (captured as the driver sends it, with
// its parameters) is run again under EXPLAIN ANALYZE, which must show the
// events scan driven by `end_at` and touching only the rows not yet ended.

vi.mock('server-only', () => ({}))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { neon } from '@neondatabase/serverless'
import { sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { calendarPrefs, events, users } from '@/db/schema'
import { getDueReminders } from '@/server/queries/reminders'
import { resetDatabase } from '../e2e/support/database'
import { restoreFetch, statementsOf } from './support/race'

const OWNER = '65700000-0000-4000-8000-000000000657'
const OTHER = '65800000-0000-4000-8000-000000000658'
const PAST_ROWS = 20_000
const MS_PER_MINUTE = 60_000
const LEAD = 10
const DURATION_MIN = 45
/** Rows of the owner's near now: two due now, one later today. */
const NEAR_TERM_ROWS = 3
const LATER_START_MIN = 180
/**
 * Rows of the owner's past the read's 60-minute horizon: one a week for the
 * coming weeks, as series generation fills a weekly series ahead. Not yet
 * ended, so they sit inside the index range and the filter drops them.
 */
const FUTURE_WEEKS = 4
const MINUTES_PER_WEEK = 7 * 24 * 60

interface PlanNode {
  readonly 'Node Type': string
  readonly 'Relation Name'?: string
  readonly 'Index Name'?: string
  readonly 'Index Cond'?: string
  readonly 'Actual Rows'?: number
  readonly 'Actual Loops'?: number
  readonly 'Rows Removed by Filter'?: number
  readonly 'Rows Removed by Index Recheck'?: number
  readonly Plans?: readonly PlanNode[]
}

interface SentQuery {
  readonly query: string
  readonly params: readonly unknown[]
}

function minutesFromNow(minutes: number): Date {
  return new Date(Date.now() + minutes * MS_PER_MINUTE)
}

/** Every node of a plan tree, depth first. */
function nodesOf(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(nodesOf)]
}

/** The reminder read's statement and parameters, as the Neon driver sends them. */
async function captureDueRead(): Promise<SentQuery> {
  const send = globalThis.fetch
  let sent: SentQuery | undefined
  globalThis.fetch = async (input, init) => {
    const [statement] = statementsOf(init)
    if (statement?.includes('"remind_minutes_before"') && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { query: string; params?: unknown[] }
      sent = { query: body.query, params: body.params ?? [] }
    }
    return send(input, init)
  }
  await getDueReminders()
  restoreFetch()
  if (!sent) throw new Error('the due reminder read sent no statement')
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
    { id: OWNER, email: 'owner@example.test', name: 'Owner' },
    { id: OTHER, email: 'other@example.test', name: 'Other' },
  ])
  await db.insert(calendarPrefs).values([
    { userId: OWNER, remindersEnabled: true },
    { userId: OTHER, remindersEnabled: true },
  ])
  // Ended, pending, timed rows with a lead: each passes every condition of the
  // read but `end_at > now`, one an hour back from an hour ago, for both users.
  for (const userId of [OWNER, OTHER]) {
    await db.execute(sql`
      insert into events (user_id, title, start_at, end_at, remind_minutes_before)
      select ${userId}, 'Past', now() - (g + 1) * interval '1 hour',
             now() - (g + 1) * interval '1 hour' + ${DURATION_MIN} * interval '1 minute',
             ${LEAD}
      from generate_series(1, ${PAST_ROWS}) as g`)
  }
  const near = [minutesFromNow(5), minutesFromNow(-5), minutesFromNow(LATER_START_MIN)]
  const future = Array.from({ length: FUTURE_WEEKS }, (_, week) =>
    minutesFromNow((week + 1) * MINUTES_PER_WEEK),
  )
  await db.insert(events).values(
    [...near, ...future].map((startAt) => ({
      userId: OWNER,
      title: 'Strength',
      startAt,
      endAt: new Date(startAt.getTime() + DURATION_MIN * MS_PER_MINUTE),
      remindMinutesBefore: LEAD,
    })),
  )
  await db.execute(sql`analyze events`)
})

afterEach(() => {
  restoreFetch()
})

describe('the due reminder read on a long history (#657)', () => {
  it('still answers the due rows only', async () => {
    const due = await getDueReminders()
    expect(due.map((r) => r.title)).toEqual(['Strength', 'Strength'])
  })

  it('scans events by (user_id, end_at), reading only the rows not yet ended', async () => {
    const plan = await explain(await captureDueRead())
    const scans = nodesOf(plan).filter((node) => node['Relation Name'] === 'events')
    expect(scans).toHaveLength(1)
    const scan = scans[0]!
    const index = nodesOf(scan).find((node) => node['Index Name'] !== undefined)
    expect(index?.['Index Name']).toBe('events_user_end_idx')
    expect(index?.['Index Cond']).toContain('end_at >')

    const loops = scan['Actual Loops'] ?? 1
    const read =
      ((scan['Actual Rows'] ?? 0) +
        (scan['Rows Removed by Filter'] ?? 0) +
        (scan['Rows Removed by Index Recheck'] ?? 0)) *
      loops
    // Every row the index range holds, near now or weeks ahead; never the past ones.
    expect(read).toBeLessThanOrEqual(NEAR_TERM_ROWS + FUTURE_WEEKS)
  })
})
