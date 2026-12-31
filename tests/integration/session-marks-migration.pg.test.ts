import { beforeEach, describe, expect, it, vi } from 'vitest'

// Migration 0071 on a real Postgres: two marks on a session, null on every stored
// row. Both land or neither, it can run again, and it gives up on a lock it cannot get.

vi.mock('server-only', () => ({}))

import { sql } from 'drizzle-orm'
import { db } from '@/db'
import { events, users } from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/migrations'

const OWNER = '71000000-0000-4000-8000-000000000001'
const STATEMENTS = migrationStatements('0071_session_marks')
const START = new Date('2027-03-01T08:00:00.000Z')
const END = new Date('2027-03-01T09:00:00.000Z')
/** Longer than the migration waits for a lock. */
const BLOCKING_SECONDS = 8
const LOCK_NOT_AVAILABLE = '55P03'

const columns = async (): Promise<unknown> =>
  (
    await db.execute(sql`
      SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE table_name = 'events' AND column_name IN ('sharing_by_hand', 'made_beside_moved')
      ORDER BY column_name`)
  ).rows

const BOTH = ['made_beside_moved', 'sharing_by_hand'].map((name) => ({
  column_name: name,
  data_type: 'boolean',
  is_nullable: 'YES',
  column_default: null,
}))

const storedRows = async (): Promise<unknown> => (await db.execute(sql`SELECT * FROM events`)).rows

async function withoutMarks(): Promise<void> {
  await db.execute(
    sql`ALTER TABLE events DROP COLUMN sharing_by_hand, DROP COLUMN made_beside_moved`,
  )
}

beforeEach(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'owner-71@example.test', name: 'Owner' })
  await db.insert(events).values({ userId: OWNER, title: 'Class', startAt: START, endAt: END })
})

describe('migration 0071', () => {
  it('adds both marks, null on a stored row that is otherwise as it was', async () => {
    await withoutMarks()
    const [before] = (await storedRows()) as Record<string, unknown>[]

    await runStatements(STATEMENTS)

    expect(await columns()).toEqual(BOTH)
    expect(await storedRows()).toEqual([
      { ...before, sharing_by_hand: null, made_beside_moved: null },
    ])
  })

  it('keeps what the marks say when it runs again', async () => {
    await db.update(events).set({ sharingByHand: true, madeBesideMoved: false })

    await runStatements(STATEMENTS)

    expect(await db.select().from(events)).toMatchObject([
      { sharingByHand: true, madeBesideMoved: false },
    ])
  })

  it('gives up on a lock it cannot get, and a new run adds both', async () => {
    await withoutMarks()
    const blocker = db.batch([
      db.execute(sql`LOCK TABLE events IN ROW EXCLUSIVE MODE`),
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
    expect(await columns()).toEqual([])
    await blocker
    await runStatements(STATEMENTS)
    expect(await columns()).toEqual(BOTH)
  })
})
