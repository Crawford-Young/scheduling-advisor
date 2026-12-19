// Helpers for the integration suites that run a migration's own statements
// (0052, 0053, 0054, 0056) on a real Postgres. Each suite mocks `server-only` itself.

import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { sql } from 'drizzle-orm'
import { db } from '@/db'

const BREAKPOINT = '--> statement-breakpoint'

/** A migration's text, read from `src/db/migrations/<tag>.sql`. */
export function migrationText(tag: string): string {
  const file = fileURLToPath(new URL(`../../../src/db/migrations/${tag}.sql`, import.meta.url))
  return readFileSync(file, 'utf8')
}

/** A migration's statements, split and trimmed as the migrator splits them. */
export function migrationStatements(tag: string): string[] {
  return migrationText(tag)
    .split(BREAKPOINT)
    .map((statement) => statement.trim())
}

/** Sends each statement on its own, in order, as the neon-http migrator does. */
export async function runStatements(statements: readonly string[]): Promise<void> {
  for (const statement of statements) await db.execute(sql.raw(statement))
}
