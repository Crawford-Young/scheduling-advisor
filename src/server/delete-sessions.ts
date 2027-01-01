// The days of imported sessions a person deletes, kept so that no rebuild brings
// them back (cybond-specs#91, docs/agents/google-import.md). Plain and
// server-only: the caller derives `userId` from `auth()` or a token.
import { and, asc, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { SERIES_STAMP } from '@/server/series-stamp'

/** What a delete returns of each row that went, for `noteDeleted`. */
export const DELETED_COLUMNS = {
  id: events.id,
  importKeys: events.importKeys,
  importDay: events.importDay,
}

export type DeletedSession = Pick<
  (typeof events)['$inferSelect'],
  'id' | 'importKeys' | 'importDay'
>

/** Whether a series was made from the Google series `key`. */
const isFrom = (key: SQL): SQL =>
  sql`${eventSeries.importFrom} @> jsonb_build_array(jsonb_build_object('key', ${key}))`

/**
 * Locks the series of `userId` made from a Google series a row of `gone` holds
 * the key of, in id order: before any session, as every rebuild takes them.
 */
const lockSeries = (userId: string, gone: SQL) =>
  db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(
      and(
        eq(eventSeries.userId, userId),
        sql`EXISTS (SELECT 1 FROM ${gone} AS g, unnest(g.import_keys) AS k(key) WHERE ${isFrom(sql`k.key`)})`,
      ),
    )
    .orderBy(asc(eventSeries.id))
    .for('update')

/**
 * The CTEs that note each day of `gone` on every series of the person made from
 * the same Google series, once. Not a day another session still stands for: it
 * is not empty then, and leaving it out could take that session too.
 */
function noting(userId: string, gone: SQL) {
  const emptied = db.$with('emptied', {
    key: sql<string>`key`.as('key'),
    skip: sql<string>`skip`.as('skip'),
  }).as(sql`
    SELECT DISTINCT k.key, to_char(g.import_day, 'YYYY-MM-DD') || ' ' || k.key AS skip
    FROM ${gone} AS g, unnest(g.import_keys) AS k(key)
    WHERE g.import_day IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM ${events} other
      WHERE other.user_id = ${userId} AND other.import_day = g.import_day
        AND k.key = ANY(other.import_keys) AND other.id NOT IN (SELECT id FROM ${gone} AS went)
    )`)
  const known = sql`coalesce(${eventSeries.importSkips}, '{}')`
  const added = sql`FROM emptied WHERE ${isFrom(sql`emptied.key`)} AND emptied.skip <> ALL(${known})`
  const noted = db.$with('noted').as(
    db
      .update(eventSeries)
      .set({
        importSkips: sql`${known} || (SELECT array_agg(emptied.skip ORDER BY emptied.skip) ${added})`,
        updatedAt: SERIES_STAMP,
      })
      .where(and(eq(eventSeries.userId, userId), sql`EXISTS (SELECT 1 ${added})`))
      .returning({ id: eventSeries.id }),
  )
  return [emptied, noted] as const
}

/**
 * Deletes the sessions `ids` of `userId`, and notes their days in the same
 * statement, so neither happens without the other. The ids that went: none
 * unless `allowed` holds. The series are found by the ids alone: `allowed` may
 * lock sessions, and a rebuild locks its series first.
 */
export async function deleteSessions(
  userId: string,
  ids: readonly string[],
  allowed?: SQL,
): Promise<readonly { readonly id: string }[]> {
  const named = [eq(events.userId, userId), inArray(events.id, [...ids])]
  const deleted = db.$with('deleted').as(
    db
      .delete(events)
      .where(and(...named, allowed))
      .returning(DELETED_COLUMNS),
  )
  const going = db
    .select({ importKeys: events.importKeys })
    .from(events)
    .where(and(...named))
  const [, gone] = await db.batch([
    lockSeries(userId, sql`(${going})`),
    db
      .with(deleted, ...noting(userId, sql`deleted`))
      .select({ id: deleted.id })
      .from(deleted),
  ])
  return gone
}

/**
 * Notes the days of rows a statement of its own has just deleted: a session's
 * delete carries a condition that may only stand in that statement
 * (tests/unit/goals-privacy.test.ts). The delete stands whatever happens here.
 * One left unnoted, or made again in between, comes back: never the reverse, a
 * day noted whose session is still there.
 */
export async function noteDeleted(
  userId: string,
  deleted: readonly DeletedSession[],
): Promise<void> {
  const known = deleted.filter(({ importKeys, importDay }) => importKeys?.length && importDay)
  if (known.length === 0) return
  const rows = known.map(({ id, importKeys, importDay }) => ({
    id,
    import_keys: importKeys,
    import_day: importDay,
  }))
  const gone = sql`jsonb_to_recordset(${JSON.stringify(rows)}::jsonb)`
  const typed = sql`(SELECT * FROM ${gone} AS r(id uuid, import_keys text[], import_day date))`
  try {
    const [emptied, noted] = noting(userId, typed)
    await db.batch([
      lockSeries(userId, typed),
      db.with(emptied, noted).select({ id: noted.id }).from(noted),
    ])
  } catch (err) {
    // The name only: a driver error holds the statement and its bound values.
    logger.error({ userId, errorName: errorName(unwrapQueryError(err)) }, 'Deleted days not noted')
  }
}
