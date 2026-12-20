import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const script = path.resolve(__dirname, '../../../scripts/db/migrate.mjs')
const dirs: Set<string> = new Set()
const migrateSource = fs.readFileSync(script, 'utf8')

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'migrate-cli-'))
  dirs.add(dir)
  return dir
}

function run(
  migrationsDir: string,
  extraEnv: Record<string, string> = {},
): SpawnSyncReturns<string> {
  return spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      // Never reached: the driver's endpoint derived from a loopback IP host is not a
      // parseable URL, so nothing connects.
      DATABASE_URL: 'postgresql://u:p@127.0.0.1:1/e2e',
      MIGRATIONS_DIR: migrationsDir,
      NODE_ENV: 'test',
      ...extraEnv,
    },
  })
}

afterEach(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
  dirs.clear()
})

describe('scripts/db/migrate.mjs folder checks', () => {
  it('refuses a migrations folder that is itself a symlink', () => {
    const root = tmp()
    const real = path.join(root, 'real')
    fs.mkdirSync(path.join(real, 'meta'), { recursive: true })
    fs.writeFileSync(path.join(real, 'meta', '_journal.json'), '{"entries":[]}')
    const link = path.join(root, 'link')
    fs.symlinkSync(real, link)
    const result = run(link)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Error: migrations folder is a symlink')
  })

  it('accepts a regular folder past the folder check', () => {
    const root = tmp()
    fs.mkdirSync(path.join(root, 'meta'))
    fs.writeFileSync(path.join(root, 'meta', '_journal.json'), '{"entries":[]}')
    const result = run(root)
    expect(result.stderr).not.toContain('symlink')
    // Past readEntries: it reached the database read, and the driver fails there (a loopback IP
    // host makes its derived HTTP endpoint an unparseable URL, so nothing connects).
    expect(result.status).toBe(1)
    expect(result.stderr).toMatch(/Error connecting to database/)
  })

  it('reports a failure before the apply as "before anything ran"', () => {
    const root = tmp()
    fs.mkdirSync(path.join(root, 'meta'))
    fs.writeFileSync(path.join(root, 'meta', '_journal.json'), '{"entries":[]}')
    const summary = path.join(root, 'summary.md')
    run(root, { APPLY: 'true', GITHUB_STEP_SUMMARY: summary })
    expect(fs.readFileSync(summary, 'utf8')).toContain('FAILED before anything ran')
  })

  it('wires the apply-started flag around the migrator and into the error summary', () => {
    const flag = migrateSource.indexOf('applyStarted = true')
    expect(flag).toBeGreaterThan(-1)
    expect(flag).toBeLessThan(migrateSource.indexOf('await migrate('))
    expect(migrateSource).toContain('errorSummary(message, { afterApply: applyStarted })')
  })
})
