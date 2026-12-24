// Every row of every table, read from the database's own catalog, so a test
// can compare the whole database before and after a change without naming a
// table. Rows are read as text, so any column type is covered.

import { sql } from 'drizzle-orm'
import { db } from '@/db'

/** Table name (as `regclass` prints it) to its rows as JSON text, sorted. */
export type DatabaseRows = ReadonlyMap<string, readonly string[]>

async function tableNames(): Promise<readonly string[]> {
  const { rows } = await db.execute<{ name: string }>(sql`
    SELECT c.oid::regclass::text AS name
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind IN ('r', 'p', 'm')
      AND n.nspname <> 'information_schema' AND n.nspname NOT LIKE 'pg\\_%'
    ORDER BY 1`)
  return rows.map((row) => row.name)
}

export async function readDatabase(): Promise<DatabaseRows> {
  const tables = new Map<string, readonly string[]>()
  for (const name of await tableNames()) {
    const { rows } = await db.execute<{ row: string }>(
      sql`SELECT to_jsonb(t)::text AS row FROM ${sql.raw(name)} t ORDER BY 1`,
    )
    tables.set(
      name,
      rows.map((row) => row.row),
    )
  }
  return tables
}

/** The rows of `after` that `before` does not hold, per table that has any. */
export function addedRows(before: DatabaseRows, after: DatabaseRows): DatabaseRows {
  const added = new Map<string, readonly string[]>()
  for (const [name, rows] of after) {
    const known = new Set(before.get(name))
    const fresh = rows.filter((row) => !known.has(row))
    if (fresh.length > 0) added.set(name, fresh)
  }
  return added
}

/**
 * The columns that identify or point at a row: every text or uuid column in a
 * primary key, a unique index or a foreign key, plus every uuid column (some
 * point at a row with no foreign key).
 */
export async function identifyingColumns(): Promise<ReadonlyMap<string, readonly string[]>> {
  const { rows } = await db.execute<{ name: string; columns: string[] }>(sql`
    SELECT a.attrelid::regclass::text AS name, json_agg(DISTINCT a.attname) AS columns
    FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
    WHERE a.attnum > 0 AND NOT a.attisdropped AND (t.typname = 'uuid' OR (t.typname = 'text' AND (
      EXISTS (SELECT 1 FROM pg_index i
        WHERE i.indrelid = a.attrelid AND i.indisunique AND a.attnum = ANY (i.indkey))
      OR EXISTS (SELECT 1 FROM pg_constraint c
        WHERE c.conrelid = a.attrelid AND c.contype = 'f' AND a.attnum = ANY (c.conkey)))))
    GROUP BY a.attrelid`)
  return new Map(rows.map((row) => [row.name, row.columns]))
}
