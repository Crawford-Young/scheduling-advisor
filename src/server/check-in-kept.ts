// A series rebuild keeps every upcoming occurrence a check-in names (#771,
// docs/agents/series-and-habits.md). A plain server-only module, never
// 'use server': its conditions sit inside the rebuild's own statements, the
// rule edit's DELETE (src/server/core/series.ts), the import sync's series
// clear (src/server/google-import/sync.ts) and the rebuilds' reads
// (`planSeriesGeneration`, src/server/generation.ts, and the sync's occurrence
// read, whose `checkedIn` the plan's `checkedInStarts` holds), so all agree on
// which rows stay.
import { eq, exists, notExists, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, events } from '@/db/schema'

/**
 * A check-in on the row of the `events` statement it sits in: the subquery of
 * an EXISTS or NOT EXISTS. By the row's id alone: a check-in only ever names
 * its own person's event (`check_ins.event_id` is unique), so this narrows
 * nothing a user condition would.
 */
function checkInOfEvent() {
  return db.select({ id: checkIns.id }).from(checkIns).where(eq(checkIns.eventId, events.id))
}

/**
 * The condition of an `events` statement that leaves out every row a check-in
 * names: a rebuild's DELETE never removes one, so the row keeps its id and the
 * check-in keeps its `event_id`.
 */
export function noCheckIn(): SQL {
  return notExists(checkInOfEvent())
}

/** The complement of `noCheckIn()`: only the rows a check-in names, the rows a rebuild keeps. */
export function hasCheckIn(): SQL {
  return exists(checkInOfEvent())
}
