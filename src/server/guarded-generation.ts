// Plain module — deliberately NO 'use server' directive: it writes event rows
// for caller-supplied series rows with no ownership predicate, exactly like
// `src/server/generation.ts`, its caller. `core/series.ts` borrows only
// `chunks`. Never client-reachable.
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { getTableColumns, sql, type SQL } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import { sqlStateOf, unwrapQueryError } from '@/lib/db-errors'
import { logger } from '@/lib/logger'
import { SERIES_STAMP } from '@/server/series-stamp'
import { storeClaimedDates, type SettledDates } from '@/server/sharing-choice-rows'

type SeriesRow = (typeof eventSeries)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']
type EventColumnKey = keyof EventInsert & keyof ReturnType<typeof getTableColumns<typeof events>>

/**
 * The most values one statement binds. Postgres caps a statement at 65,535
 * parameters; a sweep past this budget is split between statements, never
 * one series' rows (cybond-specs#53).
 */
export const MAX_STATEMENT_PARAMS = 30_000

/** A claim's bound values: the series id, its stamp and mark as read, and the new mark. */
const CLAIM_PARAMS = 4

/** A seed's bound values beyond its columns: its series' claim id. */
const SEED_CLAIM_PARAMS = 1

/** SQLSTATE class 23, integrity constraint violation: a CHECK, unique or foreign key. */
const INTEGRITY_CONSTRAINT_CLASS = '23'
/** SQLSTATE deadlock_detected: Postgres aborted this statement to free another. */
const DEADLOCK_DETECTED = '40P01'
/** SQLSTATE serialization_failure: a concurrent write won. */
const SERIALIZATION_FAILURE = '40001'

const FAILED = 'Series generation failed: the series was left as it was'

/** The version of a series row a sweep read: what its write is conditional on. */
export interface SeriesVersion {
  readonly id: SeriesRow['id']
  readonly updatedAt: SeriesRow['updatedAt']
  readonly generatedThrough: SeriesRow['generatedThrough']
}

/** What a sweep writes for one series: its occurrences and the mark they reach. */
export interface GuardedGeneration {
  readonly rows: readonly EventInsert[]
  readonly generatedThrough: Date | null
  /** The dates its sharing choices hold from now on, for those that changed. */
  readonly heldDates?: SettledDates
}

/** One series' write: the version the sweep read, and what it plans for it. */
export interface GuardedWrite {
  readonly series: SeriesVersion
  readonly plan: GuardedGeneration
}

/**
 * How the write ended: `claimed` is false when the series changed since it
 * was read, or when its own write `failed` (it was reported, and left as it
 * was for the next sweep).
 */
export interface GuardedGenerationResult {
  readonly claimed: boolean
  readonly inserted: number
  readonly failed: boolean
}

/** What one statement's run of series came to. */
interface RunOutcome {
  readonly claimed: readonly string[]
  readonly failed: readonly string[]
}

/** A value bound and cast as its column stores it. */
function bound(value: unknown, column: PgColumn): SQL {
  return sql`${sql.param(value, column)}::${sql.raw(column.getSQLType())}`
}

/**
 * The compare-and-set of every series row in `writes` (#386): the row is still
 * the one the sweep read, with the same `updated_at`, which every series write
 * but a mark-only claim stamps (#529), and the same mark. Both are compared to
 * the millisecond, because a `Date` read back holds no more: a row stamped by
 * Postgres's own `now()` carries microseconds and would otherwise never match.
 * Each series is guarded by its own version, so one that changed is left out
 * and the rest are still taken.
 */
function claimFrom(writes: readonly GuardedWrite[]): SQL {
  const tuples = writes.map(
    ({ series, plan }) =>
      sql`(${bound(series.id, eventSeries.id)}, ${bound(series.updatedAt, eventSeries.updatedAt)}, ${bound(series.generatedThrough, eventSeries.generatedThrough)}, ${bound(plan.generatedThrough, eventSeries.generatedThrough)})`,
  )
  return sql`from (values ${sql.join(tuples, sql`, `)})
    as claim (id, read_updated_at, read_generated_through, generated_through)
    where ${eventSeries.id} = claim.id
    and date_trunc('milliseconds', ${eventSeries.updatedAt}) = claim.read_updated_at
    and date_trunc('milliseconds', ${eventSeries.generatedThrough}) is not distinct from claim.read_generated_through
    returning ${eventSeries.id}`
}

/** Every series' rows as one VALUES list, each row led by its series' claim id. */
function seedValues(writes: readonly GuardedWrite[], keys: readonly EventColumnKey[]): SQL {
  const columns = getTableColumns(events)
  const tuples = writes.flatMap(({ series, plan }) =>
    plan.rows.map((row) => {
      const values = keys.map((key) => bound(row[key] ?? null, columns[key]))
      return sql`(${bound(series.id, eventSeries.id)}, ${sql.join(values, sql`, `)})`
    }),
  )
  return sql.join(tuples, sql`, `)
}

/** The columns every row of a statement sets: its first row's. */
function rowKeys(writes: readonly GuardedWrite[]): EventColumnKey[] {
  return Object.keys(writes.flatMap(({ plan }) => plan.rows)[0] ?? {}) as EventColumnKey[]
}

/** Items in order, cut into runs that each bind at most the budget. */
export function chunks<Item>(items: readonly Item[], cost: (item: Item) => number): Item[][] {
  const runs: Item[][] = []
  let run: Item[] = []
  let spent = 0
  for (const item of items) {
    const price = cost(item)
    if (run.length > 0 && spent + price > MAX_STATEMENT_PARAMS) {
      runs.push(run)
      run = []
      spent = 0
    }
    run.push(item)
    spent += price
  }
  if (run.length > 0) runs.push(run)
  return runs
}

/** The ids a statement claimed. */
async function claimedIds(statement: SQL): Promise<string[]> {
  const result = await db.execute<{ id: string }>(statement)
  return result.rows.map((row) => row.id)
}

/**
 * Whether a failed statement may be down to one series' row rather than the
 * database: a constraint the row breaks, or a lock it lost.
 */
function isRowSpecific(error: unknown): boolean {
  const code = sqlStateOf(unwrapQueryError(error))
  return (
    code !== undefined &&
    (code.startsWith(INTEGRITY_CONSTRAINT_CLASS) ||
      code === DEADLOCK_DETECTED ||
      code === SERIALIZATION_FAILURE)
  )
}

/**
 * Reports a series whose own write failed and leaves it as it was; the next
 * sweep tries it again. The logger's allowlist keeps the error's code and
 * constraint and withholds its message and detail, which hold the row.
 */
function reportFailed(seriesId: string, error: unknown): void {
  logger.error({ seriesId, error }, FAILED)
}

/**
 * What `build`'s statement for `run` claimed, and which series failed. Only a
 * row-specific failure (`isRowSpecific`) is worth sending each series again
 * on its own, so one bad series (a stored row a CHECK now refuses, say) costs
 * only itself while the rest still generate. Any other failure is the
 * database's, not a row's: it is thrown as it came, for the sweep's caller to
 * report, whether the shared statement or a series' own retry met it. A series
 * whose own statement fails for a row-specific reason is reported and marked
 * failed, even when every series of the run fails so, as a lone series is.
 */
async function claimedIn(
  run: readonly GuardedWrite[],
  build: (writes: readonly GuardedWrite[]) => SQL,
): Promise<RunOutcome> {
  try {
    return { claimed: await claimedIds(build(run)), failed: [] }
  } catch (error) {
    if (!isRowSpecific(error)) throw error
    if (run.length === 1) {
      reportFailed(run[0]!.series.id, error)
      return { claimed: [], failed: [run[0]!.series.id] }
    }
    const claimed: string[] = []
    const failed: string[] = []
    for (const write of run) {
      try {
        claimed.push(...(await claimedIds(build([write]))))
      } catch (single) {
        if (!isRowSpecific(single)) throw single
        reportFailed(write.series.id, single)
        failed.push(write.series.id)
      }
    }
    return { claimed, failed }
  }
}

/** Two ids by their code units: an order no locale changes. */
function byId(a: GuardedWrite, b: GuardedWrite): number {
  return Number(a.series.id > b.series.id) - Number(a.series.id < b.series.id)
}

/** The INSERT of every row of `writes` whose series was claimed, as a CTE. */
function insertedRows(writes: readonly GuardedWrite[]): SQL {
  const columns = getTableColumns(events)
  const keys = rowKeys(writes)
  if (keys.length === 0) return sql``
  const names = keys.map((key) => sql.identifier(columns[key].name))
  return sql`,
    inserted as (insert into ${events} (${sql.join(names, sql`, `)})
      select ${sql.join(
        names.map((name) => sql`seed.${name}`),
        sql`, `,
      )}
      from (values ${seedValues(writes, keys)}) as seed (claim_id, ${sql.join(names, sql`, `)})
      where seed.claim_id in (select id from claimed))`
}

/** The UPDATE of the choices `writes` settled whose series was claimed, as a CTE. */
function settledDates(writes: readonly GuardedWrite[]): SQL {
  const settled = writes.flatMap(({ series, plan }) =>
    [...(plan.heldDates ?? [])].map(([id, heldDates]) => ({ id, seriesId: series.id, heldDates })),
  )
  return settled.length === 0 ? sql`` : sql`, settled_dates as ${storeClaimedDates(settled)}`
}

/**
 * Claims each series, and inserts its occurrences and stores its settled dates
 * in the same statement. Such a claim stamps `updated_at` (#473); each seed
 * carries its series' id and is inserted only when that series was claimed. A
 * data-modifying CTE runs to completion whether or not the outer query reads it.
 */
function insertStatement(writes: readonly GuardedWrite[], empties: SQL = sql``): SQL {
  return sql`
    with claimed as (update ${eventSeries}
      set ${empties}${sql.identifier(eventSeries.generatedThrough.name)} = claim.generated_through,
        ${sql.identifier(eventSeries.updatedAt.name)} = ${SERIES_STAMP}
      ${claimFrom(writes)})${insertedRows(writes)}${settledDates(writes)}
    select id from claimed`
}

/**
 * Restore's write of one series (cybond-specs#91): it empties the list of deleted
 * days and inserts the sessions of those days in one statement, only while the
 * series is the one read. So the list is never emptied without them, and a second
 * run finds an empty list. Whether it was.
 */
export async function writeRestored(write: GuardedWrite): Promise<boolean> {
  const empties = sql`${sql.identifier(eventSeries.importSkips.name)} = null, `
  return (await claimedIds(insertStatement([write], empties))).length > 0
}

/**
 * Nothing to insert or settle: the claim moves the mark alone and leaves `updated_at`
 * as it was (#529), since an unbounded series' mark moves on every sweep. Two
 * sweeps that read the same row still exclude each other: the second compares
 * the mark the first has moved.
 */
function markOnlyStatement(writes: readonly GuardedWrite[]): SQL {
  return sql`update ${eventSeries}
    set ${sql.identifier(eventSeries.generatedThrough.name)} = claim.generated_through
    ${claimFrom(writes)}`
}

/**
 * A sweep's writes for all its series, each conditional on its series row
 * being the one the sweep read (#386). The mark's UPDATE is a compare-and-set,
 * and the occurrences are inserted by the SAME statement only for the series
 * it took: neon-http has no interactive transaction, and a `db.batch` cannot
 * make its INSERT depend on its UPDATE. So a series edited (or swept by
 * another request) between the read and this write gets nothing: no row from
 * the old rule lands beside the new rule's, and its mark is left alone. The
 * next sweep reads the row afresh.
 *
 * Why one statement closes the race: the UPDATE locks the series row. A rule
 * edit's batch updates that row first, so either the edit committed before
 * (the guard fails on its new `updated_at`), or it waits for this statement
 * and its DELETE then removes these rows with the rest of the old rule's.
 *
 * Every series with rows or settled dates goes in one statement and every mark alone in one
 * more (cybond-specs#53), cut only past the parameter budget, so the sweep's
 * statement count does not grow with its series. The series go in id order,
 * so two sweeps lock rows alike (not the import sync, which updates in its
 * plan's order: a deadlock between them can fail one statement). A statement
 * that fails on a row or a lost lock is retried one series at a time
 * (`claimedIn`), so one bad series is reported and the rest still generate;
 * any other failure is thrown.
 * Answers in the order asked.
 */
export async function writeGuardedGenerations(
  writes: readonly GuardedWrite[],
): Promise<GuardedGenerationResult[]> {
  const ordered = [...writes].sort(byId)
  const inserts = ({ plan }: GuardedWrite): boolean =>
    plan.rows.length > 0 || plan.heldDates !== undefined
  const inserting = ordered.filter(inserts)
  const markOnly = ordered.filter((write) => !inserts(write))
  const rowParams = SEED_CLAIM_PARAMS + rowKeys(inserting).length

  const claimed = new Set<string>()
  const failed = new Set<string>()
  const runs = [
    ...chunks(inserting, (write) => CLAIM_PARAMS + write.plan.rows.length * rowParams).map(
      (run) => ({ run, build: (claims: readonly GuardedWrite[]) => insertStatement(claims) }),
    ),
    ...chunks(markOnly, () => CLAIM_PARAMS).map((run) => ({ run, build: markOnlyStatement })),
  ]
  for (const { run, build } of runs) {
    const outcome = await claimedIn(run, build)
    for (const id of outcome.claimed) claimed.add(id)
    for (const id of outcome.failed) failed.add(id)
  }

  return writes.map(({ series, plan }) => {
    const taken = claimed.has(series.id)
    return { claimed: taken, inserted: taken ? plan.rows.length : 0, failed: failed.has(series.id) }
  })
}
