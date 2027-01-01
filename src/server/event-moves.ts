import { and, eq, sql, type SQL } from 'drizzle-orm'
import type { NeonHttpDatabase } from 'drizzle-orm/neon-http'
import type * as schema from '@/db/schema'
import { events } from '@/db/schema'
import type { EventMove } from '@/lib/schemas/event-bulk'
import type { EventTime } from '@/lib/time-changed'
import { rearmedReminderSentAt } from '@/server/reminder-rearm'
import { EVENT_ROW_COLUMNS, type EventRow } from '@/server/row-columns'

// A plain module (never 'use server'): the calendar's bulk move as ONE
// statement, and the guard every bulk write carries. neon-http has no
// transactions, and one statement is all or nothing, so a failure part-way
// leaves no event moved (#176). It takes `db` as a parameter and imports
// neither `@/db` nor env, so the e2e suite runs this exact statement against
// real Postgres (tests/e2e/signed-in/event-moves.spec.ts). Callers own
// validation and read ownership and `fixed` first for their refusal; the
// write checks both again itself (`everyRowWritable`, #247), so a row gone or
// fixed since that read, or no longer at the time its move saw, leaves every
// row unwritten.

export type EventMoveDb = NeonHttpDatabase<typeof schema>

export interface EventMovePlan {
  readonly userId: string
  readonly moves: readonly EventMove[]
  readonly now: Date
  /** A person confirmed moving fixed events; without it a fixed row moves nothing. */
  readonly allowFixed?: boolean
}

/** The time a write was made against: its row must still read so. */
export interface SeenTime {
  readonly id: string
  readonly time: EventTime
}

/** The rows one bulk write touches: every id must be `userId`'s. */
export interface BulkWriteRows {
  readonly userId: string
  readonly ids: readonly string[]
  /** A person confirmed writing fixed events; without it a fixed row refuses the write. */
  readonly allowFixed?: boolean
  readonly seen?: readonly SeenTime[]
}

function guardColumn(name: string): SQL {
  return sql`${sql.identifier('guard')}.${sql.identifier(name)}`
}

// True of every other row, and of this one while it reads as seen. Compared in
// milliseconds, the precision a client holds.
function stillReads({ id, time }: SeenTime): SQL {
  const same = (column: string, instant: string | null): SQL =>
    sql`date_trunc('milliseconds', ${guardColumn(column)}) is not distinct from ${instant}::timestamptz`
  const startSame = same(events.startAt.name, time.startAt)
  const endSame = same(events.endAt.name, time.endAt)
  return sql` and (${guardColumn(events.id.name)} <> ${id}::uuid or (${startSame} and ${endSame} and ${guardColumn(events.allDay.name)} = ${time.allDay}))`
}

/**
 * The condition a bulk write ANDs into its WHERE so it writes all or nothing
 * (#247): the count of `userId`'s rows among `ids`, fixed ones left out unless
 * `allowFixed` and ones no longer at their `seen` time, equals the id count (ids
 * are unique, held by the schemas). The
 * rows are counted `for update`, in id order, so a delete or fix still in flight
 * is waited for and counted as it commits; a plain count reads the statement's
 * snapshot, then the write skips a row deleted meanwhile and writes the rest.
 */
export function everyRowWritable(rows: BulkWriteRows): SQL {
  const { userId, ids, allowFixed, seen = [] } = rows
  const idList = sql.join(
    ids.map((id) => sql`${id}::uuid`),
    sql`, `,
  )
  const unfixed = allowFixed === true ? sql`` : sql` and not ${guardColumn(events.fixed.name)}`
  const id = guardColumn(events.id.name)
  const asSeen = sql.join(seen.map(stillReads), sql``)
  return sql`(select count(*) from (select 1 from ${events} as ${sql.identifier('guard')} where ${guardColumn(events.userId.name)} = ${userId} and ${id} in (${idList})${unfixed}${asSeen} order by ${id} for update) as ${sql.identifier('locked')}) = ${ids.length}`
}

// The moves as a VALUES list, aliased `moves`; its columns are named apart
// from `events`' own, so no reference in the statement is ambiguous.
function movesTable(moves: readonly EventMove[]): SQL {
  const rows = moves.map(
    (m) => sql`(${m.id}::uuid, ${m.startAt}::timestamptz, ${m.endAt}::timestamptz)`,
  )
  const columns = sql.join(
    ['move_id', 'move_start', 'move_end'].map((c) => sql.identifier(c)),
    sql`, `,
  )
  return sql`(values ${sql.join(rows, sql`, `)}) as ${sql.identifier('moves')}(${columns})`
}

function movesColumn(name: string): SQL {
  return sql`${sql.identifier('moves')}.${sql.identifier(name)}`
}

/**
 * Moves or resizes the session user's events in one `update … from (values
 * …)`. A row whose start changes gets its reminder re-armed (compared in the
 * database, against the stored start). Returns the updated rows: every move's,
 * or none when any id is not the user's, no longer exists, is fixed without
 * `allowFixed`, or is no longer at its move's `timeSeen` (`everyRowWritable`,
 * #247).
 */
export async function moveEventRows(db: EventMoveDb, plan: EventMovePlan): Promise<EventRow[]> {
  const { userId, moves, now, allowFixed } = plan
  const moveStart = movesColumn('move_start')
  const ids = moves.map((m) => m.id)
  const seen = moves.flatMap(({ id, timeSeen }) => (timeSeen ? [{ id, time: timeSeen }] : []))
  return db
    .update(events)
    .set({
      startAt: moveStart,
      endAt: movesColumn('move_end'),
      reminderSentAt: rearmedReminderSentAt(events.startAt, moveStart),
      // Where a session of a series began stays known however often it moves.
      movedFromAt: sql`case when ${events.seriesId} is not null and ${events.startAt} is distinct from ${moveStart} then coalesce(${events.movedFromAt}, ${events.startAt}) else ${events.movedFromAt} end`,
      updatedAt: now,
    })
    .from(movesTable(moves))
    .where(
      and(
        eq(events.userId, userId),
        sql`${events.id} = ${movesColumn('move_id')}`,
        everyRowWritable({ userId, ids, allowFixed, seen }),
      ),
    )
    .returning(EVENT_ROW_COLUMNS)
}
