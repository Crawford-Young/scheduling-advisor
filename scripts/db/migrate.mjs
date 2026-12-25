/* eslint-disable no-console -- CLI run by .github/workflows/migrate.yml; stdout is its output. */
// Applies Drizzle migrations through the neon-http migrator (the only path that works here).
// Env: DATABASE_URL (required, never printed), MIGRATIONS_DIR (default ./src/db/migrations),
// APPLY ("true" applies; anything else is a dry run that only reads), TARGET_SHA (optional
// commit of the migrations folder, shown in the summary).
// Run: node scripts/db/migrate.mjs
import fs from 'node:fs'
import path from 'node:path'
import { neon } from '@neondatabase/serverless'
import { drizzle } from 'drizzle-orm/neon-http'
import { migrate } from 'drizzle-orm/neon-http/migrator'
import {
  MIGRATIONS_SCHEMA,
  MIGRATIONS_TABLE,
  ROWS_TO_ENCRYPT_SQL,
  cleanErrorText,
  errorCause,
  errorSummary,
  isCommitSha,
  isInside,
  locateFailedStatement,
  migrationHash,
  orphanRows,
  parseJournal,
  partialApplyRange,
  pendingMigrations,
  rowsToEncryptLine,
  summaryMarkdown,
  unrecordedMigrations,
  validateAppliedRows,
} from './migration-state.mjs'

const url = process.env.DATABASE_URL ?? ''
const migrationsFolder = path.resolve(process.env.MIGRATIONS_DIR || './src/db/migrations')
const apply = process.env.APPLY === 'true'
const targetSha = isCommitSha(process.env.TARGET_SHA) ? process.env.TARGET_SHA : undefined
// Set once the migrator is about to run: an error after it is not "before anything ran".
let applyStarted = false
const UNRECORDED_LABEL = 'Not recorded as applied (the migrator will skip these)'

/** Every row of drizzle's table, or [] when the table does not exist yet (nothing applied). */
async function readApplied(sql) {
  const [{ exists }] = await sql.query('SELECT to_regclass($1) IS NOT NULL AS exists', [
    `"${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}"`,
  ])
  if (!exists) return []
  return validateAppliedRows(
    await sql.query(
      `SELECT hash, created_at FROM "${MIGRATIONS_SCHEMA}"."${MIGRATIONS_TABLE}" ORDER BY id`,
    ),
  )
}

/** The count, or null: it is advice, so a database it cannot be read from never fails a dry run. */
async function readRowsToEncrypt(sql) {
  try {
    const [{ count }] = await sql.query(ROWS_TO_ENCRYPT_SQL)
    return Number.isInteger(count) ? count : null
  } catch {
    return null
  }
}

function printList(label, items) {
  console.log(`${label} (${items.length}):${items.length === 0 ? ' none' : ''}`)
  for (const item of items) console.log(`  ${item}`)
}

const describeUnrecorded = (entries) =>
  entries.map((e) => `${e.tag} (when ${e.when}, hash ${e.hash})`)

function writeSummary(markdown) {
  const file = process.env.GITHUB_STEP_SUMMARY
  if (file) fs.appendFileSync(file, markdown)
}

/** A regular file (not a symlink, not a directory) strictly inside the migrations folder. */
function requireRegularFile(file, what) {
  if (!isInside(migrationsFolder, file)) throw new Error(`${what} resolves outside the folder`)
  if (!fs.lstatSync(file).isFile()) throw new Error(`${what} is not a regular file`)
}

/**
 * Each journal entry with its .sql text and drizzle's hash of it, plus the tags whose file is
 * missing. parseJournal validates every tag before any of them reaches a path or the output.
 */
function readEntries() {
  if (fs.lstatSync(migrationsFolder).isSymbolicLink()) {
    throw new Error('migrations folder is a symlink')
  }
  const metaDir = path.join(migrationsFolder, 'meta')
  if (fs.lstatSync(metaDir).isSymbolicLink()) throw new Error('meta is a symlink')
  const journalPath = path.join(metaDir, '_journal.json')
  requireRegularFile(journalPath, 'meta/_journal.json')
  const entries = parseJournal(fs.readFileSync(journalPath, 'utf8'))
  const hashed = []
  const missing = []
  entries.forEach((entry, i) => {
    const file = path.join(migrationsFolder, `${entry.tag}.sql`)
    if (!fs.lstatSync(file, { throwIfNoEntry: false })) {
      missing.push(entry.tag)
      return
    }
    requireRegularFile(file, `journal entry ${i} (${entry.tag}.sql)`)
    // Same read as drizzle-orm/migrator.js: Buffer -> UTF-8 string -> sha256.
    const text = fs.readFileSync(file).toString()
    hashed.push({ ...entry, text, hash: migrationHash(text) })
  })
  return { entries, hashed, missing }
}

/** Where an apply failed, what may have landed unrecorded, and the cause; also logged. */
function describeFailure(failed, hashed, pending, stillPending) {
  const pendingFiles = hashed.filter((entry) => pending.includes(entry.tag))
  const failedAt = locateFailedStatement(pendingFiles, failed?.query)
  const range = partialApplyRange(pending, stillPending, failedAt?.tag ?? null)
  const failure = {
    failedAt,
    firstUnrecorded: range.firstUnrecorded,
    mayHaveLanded: hashed.filter((entry) => range.mayHaveLanded.includes(entry.tag)),
    cause: errorCause(failed, url),
  }
  const where = failedAt
    ? `in ${failedAt.tag}, statement ${failedAt.statement} of ${failedAt.total}`
    : '(failing statement not identified)'
  console.error(`Apply FAILED ${where}.`)
  console.error(`Cause: ${failure.cause}`)
  console.error(`First pending migration with no row: ${failure.firstUnrecorded ?? 'none'}`)
  if (failure.mayHaveLanded.length > 0) {
    printList(
      'May have landed with no row recorded (row to insert once its migration is complete)',
      describeUnrecorded(failure.mayHaveLanded),
    )
  }
  return failure
}

async function main() {
  if (!url) throw new Error('DATABASE_URL is not set')
  const { entries, hashed, missing } = readEntries()
  const sql = neon(url)

  const before = await readApplied(sql)
  const pending = pendingMigrations(entries, before).map((entry) => entry.tag)
  const unrecorded = unrecordedMigrations(hashed, before)
  const orphans = orphanRows(hashed, before)
  console.log(`Mode: ${apply ? 'APPLY' : 'dry run'}`)
  if (targetSha) console.log(`Target commit: ${targetSha}`)
  console.log(`Journal entries: ${entries.length}; applied rows: ${before.length}`)
  if (missing.length > 0) printList('Missing .sql files', missing)
  printList(UNRECORDED_LABEL, describeUnrecorded(unrecorded))
  printList(
    'Recorded but not in this journal',
    orphans.map((row) => `hash ${row.hash} (created_at ${row.created_at})`),
  )
  printList('Pending', pending)
  const report = {
    apply,
    targetSha,
    journalCount: entries.length,
    appliedCount: before.length,
    pending,
    unrecorded,
    missing,
    orphans,
  }

  if (missing.length > 0) {
    writeSummary(summaryMarkdown({ ...report, refused: apply }))
    console.error('The journal names .sql files that do not exist: the migrator would fail.')
    return 1
  }
  if (!apply) {
    const rowsToEncrypt = await readRowsToEncrypt(sql)
    console.log(rowsToEncryptLine(rowsToEncrypt))
    writeSummary(summaryMarkdown({ ...report, rowsToEncrypt }))
    console.log('Dry run: nothing applied. Re-run with apply to run the pending migrations.')
    return 0
  }
  if (unrecorded.length > 0) {
    writeSummary(summaryMarkdown({ ...report, refused: true }))
    console.error(
      'Apply refused, nothing ran: the entries above need a manual decision first. Each was ' +
        'either never applied, or its file was edited after it was. See README.',
    )
    return 1
  }

  let failed = null
  if (pending.length > 0) {
    applyStarted = true
    try {
      await migrate(drizzle(sql), { migrationsFolder })
    } catch (error) {
      failed = error
    }
  }

  // Exit codes are not evidence: judge by what the table says now.
  const after = await readApplied(sql)
  const stillPending = pendingMigrations(entries, after).map((entry) => entry.tag)
  const unrecordedAfter = unrecordedMigrations(hashed, after)
  const appliedNow = pending.filter((tag) => !stillPending.includes(tag))
  const failure = failed ? describeFailure(failed, hashed, pending, stillPending) : undefined
  printList('Applied now', appliedNow)
  printList('Still pending', stillPending)
  if (unrecordedAfter.length > 0) printList(UNRECORDED_LABEL, describeUnrecorded(unrecordedAfter))
  writeSummary(
    summaryMarkdown({
      ...report,
      appliedCount: after.length,
      unrecorded: unrecordedAfter,
      orphans: orphanRows(hashed, after),
      appliedNow,
      stillPending,
      failure,
    }),
  )

  if (failed) return 1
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
    const message = cleanErrorText(error instanceof Error ? error.message : String(error), url)
    console.error(`Error: ${message}`)
    writeSummary(errorSummary(message, { afterApply: applyStarted }))
    process.exitCode = 1
  },
)
