import { beforeEach, expect, it, vi } from 'vitest'

// Migration 0070 on a real Postgres: it lands whole, it can run again, and the
// table holds its own rules.

vi.mock('server-only', () => ({}))

import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { deletedAccountGrants, promotions } from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/migrations'

const STATEMENTS = migrationStatements('0070_deleted_account_grants')
/** Longer than the migration waits for a lock. */
const BLOCKING_SECONDS = 8
const LOCK_NOT_AVAILABLE = '55P03'
const UNIQUE_VIOLATION = '23505'
const FOREIGN_KEY_VIOLATION = '23503'
const CHECK_VIOLATION = '23514'

const DEAL = randomUUID()
const OTHER_DEAL = randomUUID()
const HASH = 'a1'.repeat(32)
const ROW = { emailHash: HASH, promotionId: DEAL, deletedOn: '2026-12-01' }

const kept = () => db.select().from(deletedAccountGrants)

beforeEach(async () => {
  await resetDatabase()
  const deal = {
    kind: 'signup' as const,
    label: 'Welcome',
    tokens: 20,
    startsAt: new Date('2026-12-01T00:00:00Z'),
    endsAt: new Date('2027-12-01T00:00:00Z'),
  }
  await db.insert(promotions).values([
    { id: DEAL, ...deal },
    { id: OTHER_DEAL, ...deal },
  ])
})

it('is one statement', () => {
  expect(STATEMENTS).toHaveLength(1)
})

it('makes the table whole, and changes nothing when it runs again', async () => {
  await db.execute(sql`DROP TABLE deleted_account_grants`)

  await runStatements(STATEMENTS)
  expect(await kept()).toEqual([])
  const { rows } = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM pg_indexes
        WHERE tablename = 'deleted_account_grants') AS indexes,
      (SELECT count(*)::int FROM pg_constraint
        WHERE conrelid = 'deleted_account_grants'::regclass
          AND contype IN ('c', 'f', 'p')) AS constraints`)
  expect(rows[0]).toEqual({ indexes: 2, constraints: 3 })

  await db.insert(deletedAccountGrants).values(ROW)
  await runStatements(STATEMENTS)
  expect(await kept()).toEqual([ROW])
})

it('holds one row per hash and deal', async () => {
  await db.insert(deletedAccountGrants).values([ROW, { ...ROW, promotionId: OTHER_DEAL }])
  await expect(db.insert(deletedAccountGrants).values(ROW)).rejects.toMatchObject({
    cause: { code: UNIQUE_VIOLATION },
  })
})

it.each([
  ['an address', 'ada@example.test'],
  ['a hash in upper case', HASH.toUpperCase()],
  ['a shorter one', HASH.slice(1)],
  ['a longer one', `${HASH}0`],
])('refuses %s as the hash', async (_name, emailHash) => {
  await expect(db.insert(deletedAccountGrants).values({ ...ROW, emailHash })).rejects.toMatchObject(
    { cause: { code: CHECK_VIOLATION } },
  )
})

it('keeps a deal that has a row from being deleted, and leaves the others free', async () => {
  await db.insert(deletedAccountGrants).values(ROW)
  await expect(db.delete(promotions).where(eq(promotions.id, DEAL))).rejects.toMatchObject({
    cause: { code: FOREIGN_KEY_VIOLATION },
  })
  await db.delete(promotions).where(eq(promotions.id, OTHER_DEAL))
  expect(await kept()).toEqual([ROW])

  await db.delete(deletedAccountGrants)
  await db.delete(promotions).where(eq(promotions.id, DEAL))
  expect(await db.select().from(promotions)).toEqual([])
})

it('gives up on a lock it cannot get, and leaves nothing behind', async () => {
  const table = sql`SELECT to_regclass('deleted_account_grants') AS found`
  await db.execute(sql`DROP TABLE deleted_account_grants`)
  const blocker = db.batch([
    db.execute(sql`LOCK TABLE promotions IN ROW EXCLUSIVE MODE`),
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
  expect((await db.execute(table)).rows).toEqual([{ found: null }])
  await blocker
  await runStatements(STATEMENTS)
  expect(await kept()).toEqual([])
})
