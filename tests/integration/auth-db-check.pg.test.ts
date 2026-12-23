import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// The sign-in engine on whatever database it is pointed at. Two runs use it:
// the integration suite, on its local Postgres, and scripts/db/auth-db-check.mjs
// (the "Auth DB check" workflow), on a separate, empty Neon project, where it
// also meets Neon's TLS and transaction pooler. It writes one person of its
// own and removes them, and refuses a database that holds anyone else.
// Nothing here prints a connection string or a host.

vi.mock('server-only', () => ({}))

import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import pino from 'pino'
import { db } from '@/db'
import { accounts, authSessions, users } from '@/db/schema'
import { createAuthEngine, type AuthEngine } from '@/server/auth/engine'
import { createAuthPool } from '@/server/auth/pool'
import { Browser, signInWithGoogle, type GooglePerson } from './support/google-sign-in'

/** Set only by scripts/db/auth-db-check.mjs: a real Neon address. */
const NEON_URL = process.env.AUTH_TEST_DATABASE_URL
const POOL_URL = NEON_URL ?? process.env.E2E_PG_URL!
/** More at once than the Pool has connections. */
const BROWSERS = 8

const person: GooglePerson = {
  sub: 'auth-db-check',
  email: 'auth-db-check@example.test',
  email_verified: true,
  name: 'Auth check',
}

let pool: Pool
let engine: AuthEngine
let isOurs = false

const readUsers = () => db.select({ id: users.id }).from(users)
const readSessions = () => db.select({ id: authSessions.id }).from(authSessions)

beforeAll(async () => {
  if (!NEON_URL) {
    // Imported here only: loading it points the Neon driver at the local shim.
    const { resetDatabase } = await import('../e2e/support/database')
    await resetDatabase()
  }
  if ((await readUsers()).length > 0) {
    throw new Error('This database holds accounts. The check runs on an empty one only.')
  }
  isOurs = true
  pool = createAuthPool(POOL_URL)
  engine = createAuthEngine(pool, pino({ level: 'silent' }))
})

afterAll(async () => {
  if (isOurs) await db.delete(users)
  await pool?.end()
})

describe('the sign-in engine on this database', () => {
  it.runIf(NEON_URL !== undefined)(
    'is reached through the pooler, with the certificate checked',
    async () => {
      expect(new URL(pool.options.connectionString!).hostname.split('.')[0]).toMatch(/-pooler$/)
      const { rows } = await pool.query('SELECT 1 AS one')
      expect(rows).toEqual([{ one: 1 }])
      expect(new URL(pool.options.connectionString!).searchParams.get('sslmode')).toBe(
        'verify-full',
      )
    },
  )

  it('leaves nothing behind when a new account fails part of the way', async () => {
    await db.execute(
      sql.raw(`CREATE OR REPLACE FUNCTION auth_db_check_refuse() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the check'; END $$`),
    )
    await db.execute(
      sql.raw(`CREATE OR REPLACE TRIGGER auth_db_check_refuse BEFORE INSERT ON accounts
        FOR EACH ROW EXECUTE FUNCTION auth_db_check_refuse()`),
    )
    try {
      const answer = await signInWithGoogle(engine, person)
      expect(answer.headers.get('location')).toContain('/login?error=')
      expect(await readUsers()).toEqual([])
    } finally {
      await db.execute(sql.raw('DROP TRIGGER auth_db_check_refuse ON accounts'))
      await db.execute(sql.raw('DROP FUNCTION auth_db_check_refuse'))
    }
  })

  it('makes the account, opens it with the cookie, and ends it at sign-out', async () => {
    const browser = new Browser()
    const answer = await signInWithGoogle(engine, person, browser)
    expect(answer.headers.get('location')).toBe('/calendar')
    const { session } = await engine.readSession(browser.headers(), { refresh: true })
    expect(session?.user).toMatchObject({ email: person.email, emailVerified: true })

    const cookies = browser.headers()
    await engine.signOut(cookies)
    expect((await engine.readSession(cookies)).session).toBeNull()
    expect(await readSessions()).toEqual([])
  })

  it('reads more sessions at once than it has connections, all of one account', async () => {
    const browsers = Array.from({ length: BROWSERS }, () => new Browser())
    for (const browser of browsers) await signInWithGoogle(engine, person, browser)
    const reads = await Promise.all(browsers.map((one) => engine.readSession(one.headers())))
    const [account] = await readUsers()
    expect(new Set(reads.map(({ session }) => session?.user.id))).toEqual(new Set([account!.id]))
    expect(await readUsers()).toHaveLength(1)
    expect(await db.select({ id: accounts.id }).from(accounts)).toHaveLength(1)
    await Promise.all(browsers.map((one) => engine.signOut(one.headers())))
    expect(await readSessions()).toEqual([])
  })
})
