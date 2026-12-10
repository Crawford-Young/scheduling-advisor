// Plain module — deliberately NO 'use server' directive: it writes event rows
// for a caller-supplied series row with no ownership predicate, exactly like
// `src/server/generation.ts`, its only caller. Never client-reachable.
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { getTableColumns, sql, type SQL } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import { SERIES_STAMP } from '@/server/series-stamp'

type SeriesRow = (typeof eventSeries)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']
type EventColumnKey = keyof EventInsert & keyof ReturnType<typeof getTableColumns<typeof events>>

/** The version of a series row a sweep read: what its write is conditional on. */
export interface SeriesVersion {
  readonly id: SeriesRow['id']
  readonly updatedAt: SeriesRow['updatedAt']
  readonly generatedThrough: SeriesRow['generatedThrough']
}

/** What a sweep writes for one series: its occurrences and the mark they reach. */
export interface GuardedGeneration {
  readonly rows: readonly EventInsert[]
  readonly generatedThrough: Date
}

/** How the write ended: `claimed` is false when the series changed since it was read. */
export interface GuardedGenerationResult {
  readonly claimed: boolean
  readonly inserted: number
}

/**
 * The series row is still the one the sweep read (#386): same `updated_at`,
 * which every series write but a mark-only claim stamps (#529), and same mark. Both are compared to the
 * millisecond, because a `Date` read back holds no more: a row stamped by
 * Postgres's own `now()` carries microseconds and would otherwise never match.
 */
function unchanged(series: SeriesVersion): SQL {
  return sql`${eventSeries.id} = ${series.id}
    and date_trunc('milliseconds', ${eventSeries.updatedAt}) = ${bound(series.updatedAt, eventSeries.updatedAt)}
    and date_trunc('milliseconds', ${eventSeries.generatedThrough}) is not distinct from ${bound(series.generatedThrough, eventSeries.generatedThrough)}`
}

/** A value bound and cast as its column stores it. */
function bound(value: unknown, column: PgColumn): SQL {
  return sql`${sql.param(value, column)}::${sql.raw(column.getSQLType())}`
}

/** The rows as one VALUES list, each value bound and cast as its column stores it. */
function seedValues(rows: readonly EventInsert[], keys: readonly EventColumnKey[]): SQL {
  const columns = getTableColumns(events)
  const tuples = rows.map((row) => {
    const values = keys.map((key) => bound(row[key] ?? null, columns[key]))
    return sql`(${sql.join(values, sql`, `)})`
  })
  return sql.join(tuples, sql`, `)
}

/**
 * A sweep's write for one series, conditional on the series row being the one
 * the sweep read (#386). The mark's UPDATE is a compare-and-set, and the
 * occurrences are inserted by the SAME statement only when it took the row:
 * neon-http has no interactive transaction, and a `db.batch` cannot make its
 * INSERT depend on its UPDATE. So a series edited (or swept by another
 * request) between the read and this write gets nothing: no row from the old
 * rule lands beside the new rule's, and the mark is left alone. The next
 * sweep reads the row afresh.
 *
 * Why one statement closes the race: the UPDATE locks the series row. A rule
 * edit's batch updates that row first, so either the edit committed before
 * (the guard fails on its new `updated_at`), or it waits for this statement
 * and its DELETE then removes these rows with the rest of the old rule's.
 */
export async function writeGuardedGeneration(
  series: SeriesVersion,
  plan: GuardedGeneration,
): Promise<GuardedGenerationResult> {
  const first = plan.rows[0]
  if (first === undefined) {
    // Nothing to insert: the claim moves the mark alone and leaves `updated_at`
    // as it was (#529), since an unbounded series' mark moves on every sweep.
    // Two sweeps that read the same row still exclude each other: the second
    // compares the mark the first has moved.
    const claimed = await db
      .update(eventSeries)
      .set({ generatedThrough: plan.generatedThrough })
      .where(unchanged(series))
      .returning({ id: eventSeries.id })
    return { claimed: claimed.length > 0, inserted: 0 }
  }

  const claim = db
    .update(eventSeries)
    .set({ generatedThrough: plan.generatedThrough, updatedAt: SERIES_STAMP })
    .where(unchanged(series))
    .returning({ id: eventSeries.id })

  const columns = getTableColumns(events)
  const keys = Object.keys(first) as EventColumnKey[]
  const names = sql.join(
    keys.map((key) => sql.identifier(columns[key].name)),
    sql`, `,
  )
  const result = await db.execute(sql`
    with claimed as ${claim}
    insert into ${events} (${names})
    select seed.* from (values ${seedValues(plan.rows, keys)}) as seed
    where exists (select 1 from claimed)
    returning ${sql.identifier(columns.id.name)}`)
  const inserted = result.rows.length
  return { claimed: inserted > 0, inserted }
}
