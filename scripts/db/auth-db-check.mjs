// Runs the sign-in engine against the database AUTH_TEST_DATABASE_URL names: a
// separate, empty Neon project, never production or a branch of it. The "Auth
// DB check" workflow applies this branch's migrations there first. The checks
// themselves are tests/integration/auth-db-check.pg.test.ts, which refuses a
// database that holds accounts. Never prints the connection string.
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const NEON_HOST = /\.neon\.tech$/

/** Why this address may not be used, or null. */
function refusal(url) {
  if (!url) return 'AUTH_TEST_DATABASE_URL is not set'
  if (!URL.canParse(url)) return 'AUTH_TEST_DATABASE_URL is not a URL'
  if (!NEON_HOST.test(new URL(url).hostname)) return 'AUTH_TEST_DATABASE_URL is not a Neon address'
  if (url === process.env.DATABASE_URL) return 'AUTH_TEST_DATABASE_URL is the same as DATABASE_URL'
  return null
}

function main() {
  const refused = refusal(process.env.AUTH_TEST_DATABASE_URL)
  if (refused) {
    process.stderr.write(`auth-db-check: ${refused}. Nothing ran.\n`)
    return 1
  }
  const env = { ...process.env }
  // The suite would wipe a database these name.
  delete env.E2E_PG_URL
  delete env.DATABASE_URL
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const vitest = fileURLToPath(new URL('../../node_modules/vitest/vitest.mjs', import.meta.url))
  const { status } = spawnSync(
    process.execPath,
    [vitest, 'run', '-c', 'vitest.auth-db.config.ts'],
    { cwd: root, env, stdio: 'inherit' },
  )
  return status ?? 1
}

process.exitCode = main()
