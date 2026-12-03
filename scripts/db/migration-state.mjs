// Pure helpers for scripts/db/migrate.mjs: no I/O, unit-tested in tests/unit/scripts/.
// They mirror drizzle-orm's neon-http migrator (drizzle-orm/neon-http/migrator.js), which
// reads the ONE newest row of drizzle.__drizzle_migrations (`order by created_at desc
// limit 1`) and runs every journal entry, in journal order, whose `when` is newer.

import { createHash } from 'node:crypto'

export const MIGRATIONS_SCHEMA = 'drizzle'
export const MIGRATIONS_TABLE = '__drizzle_migrations'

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
  const journal = JSON.parse(text)
  if (!Array.isArray(journal?.entries)) throw new Error('meta/_journal.json has no entries')
  return journal.entries.map((entry, i) => {
    if (typeof entry?.tag !== 'string' || typeof entry?.when !== 'number') {
      throw new Error(`journal entry ${i} needs a string tag and a numeric when`)
    }
    return { idx: entry.idx, when: entry.when, tag: entry.tag }
  })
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
 * @param {string} label
 * @param {readonly string[]} tags
 */
function tagList(label, tags) {
  if (tags.length === 0) return `${label} (0): none`
  return `${label} (${tags.length}):\n\n${tags.map((tag) => `- \`${tag}\``).join('\n')}`
}

/**
 * Markdown for $GITHUB_STEP_SUMMARY.
 * @param {{ apply: boolean, journalCount: number, appliedCount: number,
 *   pending: readonly string[], appliedNow?: readonly string[],
 *   stillPending?: readonly string[], unrecorded?: readonly HashedEntry[],
 *   missing?: readonly string[] }} report
 * @returns {string}
 */
export function summaryMarkdown(report) {
  const unrecorded = report.unrecorded ?? []
  const missing = report.missing ?? []
  const unrecordedLabel = 'Not recorded as applied (the migrator will skip these)'
  const parts = [`## Migrations: ${report.apply ? 'apply' : 'dry run'}`]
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
    `Journal entries: ${report.journalCount} · rows in ${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE}: ${report.appliedCount}`,
    tagList('Pending', report.pending),
  )
  if (report.apply) {
    parts.push(tagList('Applied now', report.appliedNow ?? []))
    parts.push(tagList('Still pending', report.stillPending ?? []))
  }
  return `${parts.join('\n\n')}\n`
}
