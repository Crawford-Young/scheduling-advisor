import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Which index the push reminder statements use (cybond-specs#5). They look
// across every user, so migration 0064 gave them a partial index over the timed
// events with a lead. Here two users hold thousands of rows that are not due
// though they start inside the statements' window, and more that started days
// ago; each statement (captured as the driver sends it, with its parameters) is
// run again under EXPLAIN. That proves the plan: events searched through that
// index alone, over a range of start_at (the claim then updates its rows by
// primary key), so past events are not read. It does not prove a flat cost:
// more timed events with a lead inside the window still mean more rows read.

vi.mock('server-only', () => ({}))
vi.mock('@/lib/redis', () => ({ noteReminderActivity: vi.fn(), redis: {} }))

import { neon } from '@neondatabase/serverless'
import { inArray, sql } from 'drizzle-orm'
import { db } from '@/db'
import { calendarPrefs, events, pushSubscriptions, users } from '@/db/schema'
import { claimDueReminders, nextReminderDue, releaseStamped } from '@/server/cron/reminder-claims'
import { resetDatabase } from '../e2e/support/database'
import { restoreFetch, statementsOf } from './support/race'

const OWNER = '64000000-0000-4000-8000-000000000064'
const OTHER = '65000000-0000-4000-8000-000000000065'
const ROWS_PER_KIND = 4_000
/** Timed events with a lead that started days ago: in the index, outside the range. */
const PAST_ROWS = 40_000
const DUE_ROWS = 3
const LEAD = 10
const INDEX = 'events_push_due_idx'
/** The stamp of a reminder sent before this run. */
const EARLIER = '2026-01-01T00:00:00Z'

interface PlanNode {
  readonly 'Node Type': string
  readonly 'Relation Name'?: string
  readonly 'Index Name'?: string
  readonly 'Index Cond'?: string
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

/** The one statement a read sends, with its parameters, as the Neon driver sends them. */
async function capture(read: () => Promise<unknown>): Promise<SentQuery> {
  const send = globalThis.fetch
  const sent: SentQuery[] = []
  globalThis.fetch = async (input, init) => {
    if (statementsOf(init).length > 0 && typeof init?.body === 'string') {
      const body = JSON.parse(init.body) as { query: string; params?: unknown[] }
      sent.push({ query: body.query, params: body.params ?? [] })
    }
    return send(input, init)
  }
  try {
    await read()
  } finally {
    restoreFetch()
  }
  expect(sent).toHaveLength(1)
  return sent[0]!
}

/** EXPLAIN (never ANALYZE: the claim writes) of one statement with its parameters. */
async function explain({ query, params }: SentQuery): Promise<PlanNode> {
  const client = neon(process.env.DATABASE_URL!)
  const rows = (await client.query(`EXPLAIN (FORMAT JSON) ${query}`, [...params])) as Array<
    Record<string, unknown>
  >
  const raw = rows[0]?.['QUERY PLAN']
  const parsed = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>
  return parsed[0]!.Plan
}

const dueIds: string[] = []

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'owner@example.test', name: 'Owner' },
    { id: OTHER, email: 'other@example.test', name: 'Other' },
  ])
  for (const userId of [OWNER, OTHER]) {
    await db.insert(calendarPrefs).values({ userId, remindersEnabled: true })
    await db
      .insert(pushSubscriptions)
      .values({ userId, endpoint: `https://push.test/${userId}`, p256dh: 'p', auth: 'a' })
    // Four kinds of row, each failing one condition of the reads.
    await db.execute(sql`
      insert into events
        (user_id, title, start_at, end_at, status, all_day, remind_minutes_before, reminder_sent_at)
      select ${userId}, 'Not due', now() + (g % 40) * interval '1 minute',
             now() + (g % 40 + 45) * interval '1 minute',
             case when kind = 0 then 'completed' else 'pending' end,
             kind = 1,
             case when kind <> 2 then ${LEAD}::int end,
             case when kind = 3 then ${EARLIER}::timestamptz end
      from generate_series(1, ${ROWS_PER_KIND}) as g, generate_series(0, 3) as kind`)
    await db.execute(sql`
      insert into events (user_id, title, start_at, end_at, remind_minutes_before)
      select ${userId}, 'Past', now() - (1 + g % 400) * interval '1 day',
             now() - (1 + g % 400) * interval '1 day' + interval '45 minutes', ${LEAD}
      from generate_series(1, ${PAST_ROWS}) as g`)
    const due = await db.execute<{ id: string }>(sql`
      insert into events (user_id, title, start_at, end_at, remind_minutes_before)
      select ${userId}, 'Due', now() + g * interval '1 minute',
             now() + (g + 45) * interval '1 minute', ${LEAD}
      from generate_series(1, ${DUE_ROWS}) as g
      returning id`)
    dueIds.push(...due.rows.map((row) => row.id))
  }
  await db.execute(sql`analyze events`)
})

// The claim stamps the due rows: each test starts with them unstamped.
beforeEach(async () => {
  await db.update(events).set({ reminderSentAt: null }).where(inArray(events.id, dueIds))
})

describe('the push reminder statements among many events', () => {
  it.each([
    ['the next due time', nextReminderDue],
    ['the claim', claimDueReminders],
    ['the release by stamp', releaseStamped],
  ])('%s scans events through the partial index only', async (_, read) => {
    const plan = await explain(await capture(() => read(new Date())))
    const nodes = nodesOf(plan)
    const seqScans = nodes.filter(
      (node) => node['Relation Name'] === 'events' && node['Node Type'] === 'Seq Scan',
    )
    expect(seqScans).toEqual([])
    const eventIndexes = nodes.flatMap((node) => node['Index Name'] ?? [])
    expect(eventIndexes.filter((name) => /^events_(?!pkey)/.test(name))).toEqual([INDEX])
    const used = nodes.filter((node) => node['Index Name'] === INDEX)
    expect(used).not.toEqual([])
    for (const node of used) expect(node['Index Cond']).toContain('start_at >')
  })

  it('the claim takes every due event and none of the others', async () => {
    const claimed = await claimDueReminders(new Date())
    const stamped = await db
      .select({ id: events.id })
      .from(events)
      .where(sql`${events.reminderSentAt} > ${EARLIER}::timestamptz`)
    const expected = [...dueIds].sort()
    expect(expected).toHaveLength(2 * DUE_ROWS)
    expect(claimed.map((row) => row.id).sort()).toEqual(expected)
    expect(stamped.map((row) => row.id).sort()).toEqual(expected)
  })
})
