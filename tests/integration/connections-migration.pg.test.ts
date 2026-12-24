import { afterEach, beforeAll, expect, it, vi } from 'vitest'

// Migration 0065 on a real Postgres: it lands whole or not at all, it can run
// again, and it gives up on a lock instead of queueing behind it.

vi.mock('server-only', () => ({}))

import { sql } from 'drizzle-orm'
import { db } from '@/db'
import { connections, users } from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/migrations'

const OWNER = '93000000-0000-4000-8000-000000000651'
const STATEMENTS = migrationStatements('0065_connections')
/** Longer than the migration waits for a lock. */
const BLOCKING_SECONDS = 8

async function parts(): Promise<unknown> {
  const { rows } = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM pg_class WHERE relname = 'connections') AS tables,
      (SELECT count(*)::int FROM pg_class WHERE relname = 'connections_user_provider_unq') AS indexes,
      (SELECT count(*)::int FROM pg_constraint
        WHERE conname LIKE 'connections\\_%' AND contype IN ('c', 'f', 'p')) AS constraints`)
  return rows[0]
}
const NOTHING = { tables: 0, indexes: 0, constraints: 0 }
const WHOLE = { tables: 1, indexes: 1, constraints: 6 }

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'pg-connections-migration@example.test' })
})

afterEach(async () => {
  await db.execute(sql`DROP EVENT TRIGGER IF EXISTS refuse_index`)
  await db.execute(sql`DROP FUNCTION IF EXISTS refuse_index`)
})

it('is one statement', () => {
  expect(STATEMENTS).toHaveLength(1)
})

it('changes nothing when it runs again', async () => {
  const row = {
    userId: OWNER,
    provider: 'google',
    providerAccountId: 'google-651',
    refreshToken: 'v1:rt',
    scopes: 'openid',
  } as const
  await db.insert(connections).values(row)
  expect(await parts()).toEqual(WHOLE)
  await runStatements(STATEMENTS)
  expect(await parts()).toEqual(WHOLE)
  expect(await db.select().from(connections)).toMatchObject([row])
})

it('leaves nothing behind when its last step fails, and then runs whole', async () => {
  await db.execute(sql`DROP TABLE connections`)
  await db.execute(sql`
    CREATE FUNCTION refuse_index() RETURNS event_trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`)
  await db.execute(sql`
    CREATE EVENT TRIGGER refuse_index ON ddl_command_start
    WHEN TAG IN ('CREATE INDEX') EXECUTE FUNCTION refuse_index()`)
  await expect(runStatements(STATEMENTS)).rejects.toThrow()
  expect(await parts()).toEqual(NOTHING)

  await db.execute(sql`DROP EVENT TRIGGER refuse_index`)
  await runStatements(STATEMENTS)
  expect(await parts()).toEqual(WHOLE)
})

it('gives up on a lock it cannot get, and leaves nothing behind', async () => {
  await db.execute(sql`DROP TABLE connections`)
  const blocker = db.batch([
    db.execute(sql`LOCK TABLE users IN ROW EXCLUSIVE MODE`),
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
  const LOCK_NOT_AVAILABLE = '55P03'
  await expect(runStatements(STATEMENTS)).rejects.toMatchObject({
    cause: { code: LOCK_NOT_AVAILABLE },
  })
  expect(await parts()).toEqual(NOTHING)
  await blocker
  await runStatements(STATEMENTS)
  expect(await parts()).toEqual(WHOLE)
})
