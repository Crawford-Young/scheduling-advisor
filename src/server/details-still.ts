import { sql, type Column, type SQL } from 'drizzle-orm'

/** The list in `column` (jsonb) is still `read`, a value as stored or SQL NULL. */
export function detailsStill(column: Column | SQL, read: unknown): SQL {
  const stored = read === null ? null : JSON.stringify(read)
  return sql`${column} is not distinct from ${stored}::jsonb`
}
