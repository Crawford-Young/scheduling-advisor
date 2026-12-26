import { sql, type SQL } from 'drizzle-orm'
import { sqlStateOf, unwrapQueryError } from '@/lib/db-errors'

// Guards inside a `db.batch` (docs/agents/series-and-habits.md): neon-http has
// no interactive transaction, so a batch that must hold on what was read
// before it carries a statement that fails when it no longer does, and
// Postgres rolls the whole batch back. A PLAIN module (docs/agents/mcp-core.md)
// for the series merge and "Add to series".

/** SQLSTATE invalid_text_representation: a guard's marker cast to an integer. */
const INVALID_TEXT_REPRESENTATION = '22P02'
/** SQLSTATE deadlock_detected: Postgres aborted this batch to free another statement. */
const DEADLOCK_DETECTED = '40P01'

/** A guard's one column: refuses the batch with `marker` unless `ok` holds. */
export function guardSelect(marker: string, ok: SQL): SQL<null> {
  return sql<null>`(case when ${ok} then null else ${sql.raw(`'${marker}'`)} end)::int`
}

/** Whether the batch was refused by `marker`'s guard; drizzle may wrap the driver's error. */
export function isGuardRefusal(error: unknown, marker: string): boolean {
  const refused = (e: unknown): boolean => {
    const fields = e as { code?: unknown; message?: unknown } | null
    return (
      fields?.code === INVALID_TEXT_REPRESENTATION &&
      typeof fields.message === 'string' &&
      fields.message.includes(`"${marker}"`)
    )
  }
  return refused(error) || refused((error as { cause?: unknown } | null)?.cause)
}

/** Refused by `marker`'s guard, or aborted by Postgres to end a deadlock: nothing was written. */
export function isStaleBatch(error: unknown, marker: string): boolean {
  return isGuardRefusal(error, marker) || sqlStateOf(unwrapQueryError(error)) === DEADLOCK_DETECTED
}
