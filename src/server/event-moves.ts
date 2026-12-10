import { and, eq, getTableColumns, sql, type SQL } from 'drizzle-orm'
import type { NeonHttpDatabase } from 'drizzle-orm/neon-http'
import type * as schema from '@/db/schema'
import { events } from '@/db/schema'
import type { EventMove } from '@/lib/schemas/event-bulk'
import { rearmedReminderSentAt } from '@/server/reminder-rearm'

// A plain module (never 'use server'): the calendar's bulk move as ONE
// statement. neon-http has no transactions, and one statement is all or
// nothing, so a failure part-way leaves no event moved (#176). It takes `db`
// as a parameter and imports neither `@/db` nor env, so the e2e suite runs
// this exact statement against real Postgres (tests/e2e/signed-in/
// event-moves.spec.ts). Callers own validation, ownership and the fixed gate;
// the WHERE still scopes every row to the session user.

export type EventMoveDb = NeonHttpDatabase<typeof schema>

type EventRow = (typeof events)['$inferSelect']

export interface EventMovePlan {
  readonly userId: string
  readonly moves: readonly EventMove[]
  readonly now: Date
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
 * database, against the stored start). Returns the updated rows; an id that
 * is not the user's (or no longer exists) simply matches nothing.
 */
export async function moveEventRows(db: EventMoveDb, plan: EventMovePlan): Promise<EventRow[]> {
  const { userId, moves, now } = plan
  const moveStart = movesColumn('move_start')
  return db
    .update(events)
    .set({
      startAt: moveStart,
      endAt: movesColumn('move_end'),
      reminderSentAt: rearmedReminderSentAt(events.startAt, moveStart),
      updatedAt: now,
    })
    .from(movesTable(moves))
    .where(and(eq(events.userId, userId), sql`${events.id} = ${movesColumn('move_id')}`))
    .returning(getTableColumns(events))
}
