import { spawnSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

// What a failed calendar write prints, on a real Postgres that refuses it: all
// of stdout and stderr of a separate process, so nothing that writes past the
// logger is missed.

vi.mock('server-only', () => ({}))

import { sql } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, users } from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '93000000-0000-4000-8000-000000000641'
const PLAIN_TOKENS = ['plain-stored-access', 'plain-stored-refresh'] as const
const GOOGLE_ACCOUNT = 'google-account-641'
const root = (path: string): string => fileURLToPath(new URL(`../../${path}`, import.meta.url))
/** The TypeScript loader drizzle-kit brings: the process below runs outside vitest. */
const kit = createRequire(createRequire(import.meta.url).resolve('drizzle-kit'))
const TYPESCRIPT_LOADER = pathToFileURL(kit.resolve('tsx')).href

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: OWNER, email: 'pg-connections-output@example.test' })
  await db.insert(accounts).values({
    userId: OWNER,
    type: 'oidc',
    provider: 'google',
    providerAccountId: GOOGLE_ACCOUNT,
    scope: 'openid https://www.googleapis.com/auth/calendar.events.owned',
    access_token: PLAIN_TOKENS[0],
    refresh_token: PLAIN_TOKENS[1],
  })
  await db.execute(sql`
    CREATE FUNCTION refuse_write() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`)
  for (const table of [accounts, sql.raw('connections')]) {
    await db.execute(sql`
      CREATE TRIGGER refuse BEFORE INSERT OR UPDATE OR DELETE ON ${table}
      FOR EACH STATEMENT EXECUTE FUNCTION refuse_write()`)
  }
})

afterAll(async () => {
  await db.execute(sql`DROP FUNCTION refuse_write CASCADE`)
})

it('never holds a token, whichever write fails', () => {
  const { stdout, stderr, status } = spawnSync(
    process.execPath,
    [
      '--conditions=react-server',
      `--import=${TYPESCRIPT_LOADER}`,
      `--import=${root('tests/e2e/support/neon-fetch-redirect.mjs')}`,
      root('tests/integration/support/failing-connection-writes.ts'),
      OWNER,
    ],
    { cwd: root(''), encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' } },
  )
  const output = `${stdout}\n${stderr}`

  // PLAIN_TOKENS are stored ones; `plain-new-…` are the ones a write was saving.
  for (const token of PLAIN_TOKENS) expect(output).not.toContain(token)
  expect(output).not.toMatch(/plain-(?:stored|new)/)
  // Nor an encrypted one, nor whose calendar it is.
  expect(output).not.toContain('v1:')
  expect(output).not.toContain(GOOGLE_ACCOUNT)

  // The failures did happen, and were printed both ways.
  expect(output).not.toContain('did not fail')
  for (const write of [
    'saveConnection',
    'saveAccessToken',
    'markReconnectNeeded',
    'dropGoogleGrants',
    'forgetGoogleConnection',
    'syncGoogleAccount',
  ]) {
    expect(output).toContain(`${write} failed`)
  }
  expect(output).toContain('A write failed')
  expect(output).toContain('A connection query failed (SQLSTATE P0001)')
  expect(status).toBe(0)
})
