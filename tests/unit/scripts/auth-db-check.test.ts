import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

const script = path.resolve(__dirname, '../../../scripts/db/auth-db-check.mjs')
const NEON = 'postgresql://someone:secret-word@ep-check-1.eu.aws.neon.tech/app'

function run(env: Record<string, string>): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'test', ...env },
  })
}

// What the check then does to the database it is given:
// tests/integration/auth-db-check.pg.test.ts.
describe('scripts/db/auth-db-check.mjs', () => {
  it.each([
    ['is not set', {}],
    ['is not a URL', { AUTH_TEST_DATABASE_URL: 'secret-word' }],
    ['is not a Neon address', { AUTH_TEST_DATABASE_URL: 'postgresql://u:secret-word@db.test/app' }],
    ['is the same as DATABASE_URL', { AUTH_TEST_DATABASE_URL: NEON, DATABASE_URL: NEON }],
  ])('runs nothing when the address %s, and never prints it', (reason, env) => {
    const { status, stdout, stderr } = run(env)
    expect(status).toBe(1)
    expect(stdout).toBe('')
    expect(stderr).toBe(`auth-db-check: AUTH_TEST_DATABASE_URL ${reason}. Nothing ran.\n`)
    expect(stderr).not.toContain('secret-word')
  })
})
