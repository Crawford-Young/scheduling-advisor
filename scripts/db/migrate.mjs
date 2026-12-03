/* eslint-disable no-console -- CLI run by .github/workflows/migrate.yml; stdout is its output. */
// Applies Drizzle migrations through the neon-http migrator (the only path that works here).
// Env: DATABASE_URL (required, never printed), MIGRATIONS_DIR (default ./src/db/migrations),
// APPLY ("true" applies; anything else is a dry run that only reads).
// Run: node scripts/db/migrate.mjs
import fs from 'node:fs'
import path from 'node:path'
import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import { migrate } from 'drizzle-orm/neon-http/migrator'
import {
  MIGRATIONS_SCHEMA,
  MIGRATIONS_TABLE,
  migrationHash,
  parseJournal,
  pendingMigrations,
  summaryMarkdown,
  unrecordedMigrations,
} from './migration-state.mjs'

const url = process.env.DATABASE_URL ?? ''
const migrationsFolder = path.resolve(process.env.MIGRATIONS_DIR || './src/db/migrations')
const apply = process.env.APPLY === 'true'

/** Error text with the connection string scrubbed, in case a driver error echoes it. */
function describe(error) {
  const message = error instanceof Error ? error.message : String(error)
  return url ? message.split(url).join('[DATABASE_URL]') : message
}

/** Every row of drizzle's table, or [] when the table does not exist yet (nothing applied). */
async function readApplied(sql) {
  const [{ exists }] = await sql.query('SELECT to_regclass($1) IS NOT NULL AS exists', [
    `"${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}"`,
  ])
  if (!exists) return []
  return sql.query(
    `SELECT hash, created_at FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ORDER BY id`,
  )
}

function printList(label, tags) {
  console.log(`${label} (${tags.length}):${tags.length === 0 ? ' none' : ''}`)
  for (const tag of tags) console.log(`  ${tag}`)
}

function writeSummary(report) {
  const file = process.env.GITHUB_STEP_SUMMARY
  if (file) fs.appendFileSync(file, summaryMarkdown(report))
}

/** Each journal entry with drizzle's hash of its .sql file, plus the tags whose file is missing. */
function readEntries() {
  const journalPath = path.join(migrationsFolder, 'meta', '_journal.json')
  const entries = parseJournal(fs.readFileSync(journalPath, 'utf8'))
  const hashed = []
  const missing = []
  for (const entry of entries) {
    const file = path.join(migrationsFolder, `${entry.tag}.sql`)
    if (!fs.existsSync(file)) {
      missing.push(entry.tag)
      continue
    }
    // Same read as drizzle-orm/migrator.js: Buffer -> UTF-8 string -> sha256.
    hashed.push({ ...entry, hash: migrationHash(fs.readFileSync(file).toString()) })
  }
  return { entries, hashed, missing }
}

function printUnrecorded(unrecorded) {
  printList(
    'Not recorded as applied (the migrator will skip these)',
    unrecorded.map((e) => `${e.tag} (when ${e.when}, hash ${e.hash})`),
  )
}

async function main() {
  if (!url) throw new Error('DATABASE_URL is not set')
  const { entries, hashed, missing } = readEntries()
  const sql = neon(url)

  const before = await readApplied(sql)
  const pending = pendingMigrations(entries, before).map((entry) => entry.tag)
  const unrecorded = unrecordedMigrations(hashed, before)
  console.log(`Mode: ${apply ? 'APPLY' : 'dry run'}`)
  console.log(`Migrations folder: ${path.relative(process.cwd(), migrationsFolder) || '.'}`)
  console.log(`Journal entries: ${entries.length}; applied rows: ${before.length}`)
  if (missing.length > 0) printList('Missing .sql files', missing)
  printUnrecorded(unrecorded)
  printList('Pending', pending)
  const report = {
    apply,
    journalCount: entries.length,
    appliedCount: before.length,
    pending,
    unrecorded,
    missing,
  }

  if (missing.length > 0) {
    writeSummary(report)
    console.error('The journal names .sql files that do not exist: the migrator would fail.')
    return 1
  }
  if (!apply) {
    writeSummary(report)
    console.log('Dry run: nothing applied. Re-run with apply to run the pending migrations.')
    return 0
  }
  if (unrecorded.length > 0) {
    writeSummary({ ...report, appliedNow: [], stillPending: pending })
    console.error(
      'Not applying: the entries above need a manual decision first. Each was either never ' +
        'applied, or its file was edited after it was. See README, "Applying migrations".',
    )
    return 1
  }

  let failure = null
  if (pending.length > 0) {
    try {
      await migrate(drizzle(sql), { migrationsFolder })
    } catch (error) {
      failure = error
    }
  }

  // Exit codes are not evidence: judge by what the table says now.
  const after = await readApplied(sql)
  const stillPending = pendingMigrations(entries, after).map((entry) => entry.tag)
  const unrecordedAfter = unrecordedMigrations(hashed, after)
  const appliedNow = pending.filter((tag) => !stillPending.includes(tag))
  printList('Applied now', appliedNow)
  printList('Still pending', stillPending)
  if (unrecordedAfter.length > 0) printUnrecorded(unrecordedAfter)
  writeSummary({
    ...report,
    appliedCount: after.length,
    unrecorded: unrecordedAfter,
    appliedNow,
    stillPending,
  })

  if (failure) {
    // neon-http has no transactions and the migrator records rows only after every
    // migration ran, so statements before the failure may have landed unrecorded.
    console.error(`Migration failed: ${describe(failure)}`)
    console.error('Statements before the failure may have run without being recorded.')
    return 1
  }
  if (stillPending.length > 0 || unrecordedAfter.length > 0) {
    console.error('Migrator finished but entries are still pending or unrecorded.')
    return 1
  }
  return 0
}

main().then(
  (code) => {
    process.exitCode = code
  },
  (error) => {
    console.error(`Error: ${describe(error)}`)
    process.exitCode = 1
  },
)
