import { beforeEach, expect, it, vi } from 'vitest'

// Migration 0068 on a real Postgres: it lands whole, it can run again, and the
// table holds its own rules.

vi.mock('server-only', () => ({}))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { siteBlockRules, users } from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, runStatements } from './support/migrations'

const OWNER = '93000000-0000-4000-8000-000000000681'
const OTHER = '93000000-0000-4000-8000-000000000682'
const STATEMENTS = migrationStatements('0068_site_block_rules')
/** Longer than the migration waits for a lock. */
const BLOCKING_SECONDS = 8
const LOCK_NOT_AVAILABLE = '55P03'
const UNIQUE_VIOLATION = '23505'
const CHECK_VIOLATION = '23514'

const RULE = { userId: OWNER, domain: 'chess.example', unblockTitles: ['Puzzles'] }

const rules = () => db.select().from(siteBlockRules).orderBy(siteBlockRules.domain)

beforeEach(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-site-rules@example.test' },
    { id: OTHER, email: 'pg-site-rules-other@example.test' },
  ])
})

it('is one statement', () => {
  expect(STATEMENTS).toHaveLength(1)
})

it('makes the table whole, and changes nothing when it runs again', async () => {
  await db.execute(sql`DROP TABLE site_block_rules`)

  await runStatements(STATEMENTS)
  expect(await rules()).toEqual([])
  const { rows } = await db.execute(sql`
    SELECT
      (SELECT count(*)::int FROM pg_indexes WHERE tablename = 'site_block_rules') AS indexes,
      (SELECT count(*)::int FROM pg_constraint
        WHERE conrelid = 'site_block_rules'::regclass AND contype IN ('c', 'f', 'p')) AS constraints`)
  expect(rows[0]).toEqual({ indexes: 2, constraints: 5 })

  const [rule] = await db.insert(siteBlockRules).values(RULE).returning()
  await runStatements(STATEMENTS)
  expect(await rules()).toEqual([rule])
})

it('holds one rule per person and domain, and starts with no titles', async () => {
  await db.insert(siteBlockRules).values(RULE)
  await expect(db.insert(siteBlockRules).values(RULE)).rejects.toMatchObject({
    cause: { code: UNIQUE_VIOLATION },
  })
  await db.insert(siteBlockRules).values({ userId: OTHER, domain: RULE.domain })
  expect((await rules()).map(({ userId, unblockTitles }) => [userId, unblockTitles])).toEqual(
    expect.arrayContaining([
      [OWNER, ['Puzzles']],
      [OTHER, []],
    ]),
  )
})

it.each([
  ['an empty domain', { domain: '' }],
  ['a domain past 253 characters', { domain: 'a'.repeat(254) }],
  ['a domain in upper case', { domain: 'Chess.example' }],
  ['titles that are not a list', { unblockTitles: { title: 'Puzzles' } as never }],
])('refuses %s', async (_name, change) => {
  await expect(db.insert(siteBlockRules).values({ ...RULE, ...change })).rejects.toMatchObject({
    cause: { code: CHECK_VIOLATION },
  })
})

it('goes with its person, and leaves other people’s rules', async () => {
  await db.insert(siteBlockRules).values([RULE, { ...RULE, userId: OTHER }])
  await db.delete(users).where(eq(users.id, OWNER))
  expect((await rules()).map(({ userId }) => userId)).toEqual([OTHER])
})

it('gives up on a lock it cannot get, and leaves nothing behind', async () => {
  const table = sql`SELECT to_regclass('site_block_rules') AS found`
  await db.execute(sql`DROP TABLE site_block_rules`)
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
  await expect(runStatements(STATEMENTS)).rejects.toMatchObject({
    cause: { code: LOCK_NOT_AVAILABLE },
  })
  expect((await db.execute(table)).rows).toEqual([{ found: null }])
  await blocker
  await runStatements(STATEMENTS)
  expect(await rules()).toEqual([])
})
