// Pure helpers for scripts/db/migrate.mjs: no I/O, unit-tested in tests/unit/scripts/.
// They mirror drizzle-orm's neon-http migrator (drizzle-orm/neon-http/migrator.js), which
// reads the ONE newest row of drizzle.__drizzle_migrations (`order by created_at desc
// limit 1`) and runs every journal entry, in journal order, whose `when` is newer.

import { createHash } from 'node:crypto'
import path from 'node:path'

export const MIGRATIONS_SCHEMA = 'drizzle'
export const MIGRATIONS_TABLE = '__drizzle_migrations'
/** drizzle-kit's tag shape. Anything else from a ref never reaches a path, stdout or the summary. */
export const TAG_PATTERN = /^\d{4}_[a-z0-9_]+$/
const STATEMENT_BREAKPOINT = '--> statement-breakpoint'
const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/
const MAX_ERROR_CHARS = 500
// Bidi overrides/isolates and marks, plus every control character left after whitespace folds.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/**
 * How many `accounts` rows scripts/encrypt-account-tokens.mjs would still update. It answers a
 * count and nothing else: no row, id or token leaves the database.
 */
export const ROWS_TO_ENCRYPT_SQL = `SELECT count(*)::int AS count FROM accounts
WHERE (access_token <> '' AND access_token NOT LIKE 'v1:%')
   OR (refresh_token <> '' AND refresh_token NOT LIKE 'v1:%')`

/** The dry run's line for that count, or for a count that could not be read (null). */
export function rowsToEncryptLine(count) {
  return `Rows for scripts/encrypt-account-tokens.mjs to update: ${count ?? 'unknown'}`
}

/**
 * @typedef {{ readonly idx?: number, readonly when: number, readonly tag: string }} JournalEntry
 * @typedef {{ readonly hash?: string, readonly created_at: string | number | null }} AppliedRow
 * @typedef {JournalEntry & { readonly hash: string }} HashedEntry
 */

/**
 * The hash drizzle records for a migration: sha256 hex of the .sql file read as a UTF-8 string
 * (`readFileSync(file).toString()` in drizzle-orm/migrator.js), so pass exactly that string.
 * @param {string} text
 * @returns {string}
 */
export function migrationHash(text) {
  return createHash('sha256').update(text).digest('hex')
}

/**
 * Parses meta/_journal.json and returns its entries in file order.
 * @param {string} text
 * @returns {JournalEntry[]}
 */
export function parseJournal(text) {
  let journal
  try {
    journal = JSON.parse(text)
  } catch {
    // V8's message quotes the input, which comes from the ref: never echo it.
    throw new Error('meta/_journal.json is not valid JSON')
  }
  if (!Array.isArray(journal?.entries)) throw new Error('meta/_journal.json has no entries')
  return journal.entries.map((entry, i) => {
    if (typeof entry?.tag !== 'string' || typeof entry?.when !== 'number') {
      throw new Error(`journal entry ${i} needs a string tag and a numeric when`)
    }
    if (!TAG_PATTERN.test(entry.tag)) {
      throw new Error(`journal entry ${i} has an invalid tag (expected NNNN_lowercase_words)`)
    }
    return { idx: entry.idx, when: entry.when, tag: entry.tag }
  })
}

const HASH_PATTERN = /^[0-9a-f]{64}$/
const CREATED_AT_PATTERN = /^\d{1,16}$/

/**
 * Rows read back from the migrations table are printed (hash, created_at), and a hostile
 * migration can write anything into them: refuse a row whose hash is not sha256 hex or whose
 * created_at is not a non-negative integer (or null, which reads as 0). Never echoes the value.
 * @param {readonly AppliedRow[]} rows
 * @returns {readonly AppliedRow[]}
 */
export function validateAppliedRows(rows) {
  rows.forEach((row, i) => {
    const at = row.created_at
    const okAt =
      at === null ||
      (typeof at === 'number' && Number.isSafeInteger(at) && at >= 0) ||
      (typeof at === 'string' && CREATED_AT_PATTERN.test(at))
    if (typeof row.hash !== 'string' || !HASH_PATTERN.test(row.hash) || !okAt) {
      throw new Error(`migrations table row ${i} has a malformed hash or created_at`)
    }
  })
  return rows
}

/**
 * The `created_at` the migrator compares against: the newest row, or null when the table is
 * empty or missing. Postgres sorts NULL first under DESC, so a null row wins and reads as 0.
 * @param {readonly AppliedRow[]} rows
 * @returns {number | null}
 */
export function latestApplied(rows) {
  if (rows.length === 0) return null
  if (rows.some((row) => row.created_at === null)) return 0
  return Math.max(...rows.map((row) => Number(row.created_at)))
}

/**
 * Journal entries the migrator would run next, in the order it runs them.
 * @param {readonly JournalEntry[]} entries
 * @param {readonly AppliedRow[]} rows
 * @returns {JournalEntry[]}
 */
export function pendingMigrations(entries, rows) {
  const latest = latestApplied(rows)
  return entries.filter((entry) => latest === null || latest < entry.when)
}

/**
 * Entries the migrator treats as done (`when` at or before the newest row) whose hash is not in
 * the table: never applied, or the file changed after it was. The migrator skips them for good.
 * @param {readonly HashedEntry[]} entries
 * @param {readonly AppliedRow[]} rows
 * @returns {HashedEntry[]}
 */
export function unrecordedMigrations(entries, rows) {
  const latest = latestApplied(rows)
  if (latest === null) return []
  const recorded = new Set(rows.map((row) => row.hash))
  return entries.filter((entry) => entry.when <= latest && !recorded.has(entry.hash))
}

/**
 * Rows whose hash matches no journal entry, e.g. a feature branch's migration when `ref` is main.
 * @param {readonly HashedEntry[]} entries
 * @param {readonly AppliedRow[]} rows
 * @returns {AppliedRow[]}
 */
export function orphanRows(entries, rows) {
  const known = new Set(entries.map((entry) => entry.hash))
  return rows.filter((row) => !known.has(row.hash))
}

/**
 * Whether `file` resolves strictly inside `dir`.
 * @param {string} dir
 * @param {string} file
 */
export function isInside(dir, file) {
  const relative = path.relative(path.resolve(dir), path.resolve(file))
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

/** @param {string | undefined} value */
export function isCommitSha(value) {
  return typeof value === 'string' && COMMIT_SHA_PATTERN.test(value)
}

/**
 * The migration and 1-based statement whose text is the query that failed, split the way
 * drizzle's migrator splits a file.
 * @param {readonly { tag: string, text: string }[]} migrations
 * @param {string | undefined} query
 * @returns {{ tag: string, statement: number, total: number } | null}
 */
export function locateFailedStatement(migrations, query) {
  if (typeof query !== 'string') return null
  const wanted = query.trim()
  for (const { tag, text } of migrations) {
    const statements = text.split(STATEMENT_BREAKPOINT)
    const index = statements.findIndex((statement) => statement.trim() === wanted)
    if (index !== -1) return { tag, statement: index + 1, total: statements.length }
  }
  return null
}

/**
 * After a failed apply: the first pending entry with no row, and the pending entries from it
 * through the failing one (to the end when unknown) whose statements may have landed.
 * @param {readonly string[]} pending
 * @param {readonly string[]} stillPending
 * @param {string | null} failedTag
 */
export function partialApplyRange(pending, stillPending, failedTag) {
  const firstUnrecorded = stillPending[0] ?? null
  if (firstUnrecorded === null) return { firstUnrecorded, mayHaveLanded: [] }
  const start = pending.indexOf(firstUnrecorded)
  const failed = failedTag === null ? -1 : pending.indexOf(failedTag)
  const end = failed >= start ? failed + 1 : pending.length
  return { firstUnrecorded, mayHaveLanded: pending.slice(start, end) }
}

/**
 * One safe line: the connection string scrubbed, whitespace folded, control and bidi characters
 * removed (no workflow command can start a line), backticks neutralised, length capped.
 * @param {string} text
 * @param {string} secret
 */
export function cleanErrorText(text, secret) {
  const scrubbed = secret ? text.split(secret).join('[DATABASE_URL]') : text
  const line = scrubbed.replace(/\s+/g, ' ').replace(UNSAFE_CHARS, '').replace(/`/g, "'").trim()
  return line.length > MAX_ERROR_CHARS ? `${line.slice(0, MAX_ERROR_CHARS)}…` : line
}

/**
 * What went wrong, safe to print. A failed query (DrizzleQueryError, which has `query`) is
 * reported by its Postgres cause only: its own message embeds the SQL text from the ref.
 * @param {unknown} error
 * @param {string} secret
 */
export function errorCause(error, secret) {
  if (error instanceof Error && 'query' in error) {
    const cause = error.cause
    if (!(cause instanceof Error)) return 'the database returned no error detail'
    const code = 'code' in cause && cause.code ? ` (SQLSTATE ${cause.code})` : ''
    return cleanErrorText(`${cause.message}${code}`, secret)
  }
  return cleanErrorText(error instanceof Error ? error.message : String(error), secret)
}

/**
 * Summary for a run that stopped on an error. By default nothing ran; with `afterApply` the
 * apply had started, so the database state is unknown. Pass text built by this script.
 * @param {string} message
 * @param {{ afterApply?: boolean }} [options]
 */
export function errorSummary(message, options = {}) {
  const title = options.afterApply
    ? 'FAILED after the apply started (state unknown: re-run a dry run to read it)'
    : 'FAILED before anything ran'
  return `## Migrations: ${title}\n\n${message}\n`
}

/**
 * @param {string} label
 * @param {readonly string[]} tags
 */
function tagList(label, tags) {
  if (tags.length === 0) return `${label} (0): none`
  return `${label} (${tags.length}):\n\n${tags.map((tag) => `- \`${tag}\``).join('\n')}`
}

/**
 * @typedef {{ failedAt: { tag: string, statement: number, total: number } | null,
 *   firstUnrecorded: string | null, mayHaveLanded: readonly HashedEntry[], cause: string }} Failure
 */

/** @param {Failure} failure */
function failureBlock(failure) {
  const where = failure.failedAt
    ? `in \`${failure.failedAt.tag}\`, statement ${failure.failedAt.statement} of ${failure.failedAt.total}.`
    : '(failing statement not identified).'
  const lines = [
    `**Apply FAILED** ${where}`,
    `First pending migration with no row: ${failure.firstUnrecorded ? `\`${failure.firstUnrecorded}\`` : 'none'}.`,
  ]
  if (failure.mayHaveLanded.length > 0) {
    lines.push(
      `Statements of these may already have landed with no row recorded (neon-http has no transactions). Each row to insert once its migration is complete:\n\n${failure.mayHaveLanded
        .map((e) => `- \`${e.tag}\` (when ${e.when}, hash \`${e.hash}\`)`)
        .join('\n')}`,
      'A re-run stops at the first statement that already landed. See README, "If an apply fails part-way".',
    )
  }
  lines.push(`Cause:\n\n\`\`\`text\n${failure.cause}\n\`\`\``)
  return lines.join('\n\n')
}

/**
 * Markdown for $GITHUB_STEP_SUMMARY. Every string in it is a validated tag, a hash, a number,
 * a commit SHA or text that went through cleanErrorText.
 * @param {{ apply: boolean, journalCount: number, appliedCount: number,
 *   pending: readonly string[], appliedNow?: readonly string[],
 *   stillPending?: readonly string[], unrecorded?: readonly HashedEntry[],
 *   missing?: readonly string[], orphans?: readonly AppliedRow[], targetSha?: string,
 *   rowsToEncrypt?: number | null,
 *   refused?: boolean, failure?: Failure }} report
 * @returns {string}
 */
export function summaryMarkdown(report) {
  const unrecorded = report.unrecorded ?? []
  const missing = report.missing ?? []
  const orphans = report.orphans ?? []
  const unrecordedLabel = 'Not recorded as applied (the migrator will skip these)'
  const parts = [`## Migrations: ${report.apply ? 'apply' : 'dry run'}`]
  if (report.targetSha) parts.push(`Target commit: \`${report.targetSha}\``)
  if (report.refused) {
    parts.push(
      missing.length > 0
        ? '**Apply refused: nothing ran.** The journal names .sql files that do not exist, so the migrator would fail.'
        : '**Apply refused: nothing ran.** The entries listed as not recorded need a manual decision first (see README, "Applying migrations").',
    )
  }
  if (report.failure) parts.push(failureBlock(report.failure))
  if (missing.length > 0) {
    parts.push(
      `**Missing .sql files (${missing.length}):**\n\n${missing.map((tag) => `- \`${tag}.sql\``).join('\n')}`,
    )
  }
  parts.push(
    unrecorded.length === 0
      ? `${unrecordedLabel} (0): none`
      : `**${unrecordedLabel} (${unrecorded.length}):**\n\n${unrecorded
          .map((e) => `- \`${e.tag}\` (when ${e.when}, hash \`${e.hash}\`)`)
          .join('\n')}`,
  )
  parts.push(
    orphans.length === 0
      ? 'Recorded but not in this journal (0): none'
      : `Recorded but not in this journal (${orphans.length}):\n\n${orphans
          .map((row) => `- hash \`${row.hash}\` (created_at ${row.created_at})`)
          .join('\n')}`,
  )
  parts.push(
    `Journal entries: ${report.journalCount} · rows in ${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE}: ${report.appliedCount}`,
    tagList('Pending', report.pending),
  )
  if (report.rowsToEncrypt !== undefined) parts.push(rowsToEncryptLine(report.rowsToEncrypt))
  if (report.apply && !report.refused) {
    parts.push(tagList('Applied now', report.appliedNow ?? []))
    parts.push(tagList('Still pending', report.stillPending ?? []))
  }
  return `${parts.join('\n\n')}\n`
}
