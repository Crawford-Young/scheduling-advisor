import { and, asc, inArray, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'

// A plain server-only module, never 'use server' and never client-reachable:
// its callers pass the condition that scopes every row to its owner.

/** A row a rebuild is about to insert. */
export type PlannedRow = typeof events.$inferInsert

/** The stored row a planned one is written over. */
export interface KeptRow {
  readonly id: string
  readonly row: PlannedRow
}

const MS_PER_MINUTE = 60_000
/**
 * How long after `now` the rebuild's batch may still land: past the calendar
 * sync's ten-minute lease (`SYNC_LEASE_MS`), the longest of its callers.
 */
const WRITE_DELAY_MS = 15 * MS_PER_MINUTE

function slotKey(row: Pick<PlannedRow, 'seriesId' | 'startAt' | 'remindMinutesBefore'>): string {
  return [row.seriesId, row.startAt?.getTime(), row.remindMinutesBefore].join('|')
}

/** Whether the row's reminder has opened, or opens before the batch could land. */
function mayBeReminded(row: PlannedRow, now: Date): boolean {
  if (!row.startAt || typeof row.remindMinutesBefore !== 'number') return false
  const opensAtMs = row.startAt.getTime() - row.remindMinutesBefore * MS_PER_MINUTE
  return opensAtMs <= now.getTime() + WRITE_DELAY_MS
}

/**
 * Which planned rows a rebuild writes over the stored row it would have removed,
 * and which it inserts (cybond-specs#5). A series' row at the same start with the
 * same lead keeps its id, and so its `reminder_sent_at`: a reminder already
 * pushed does not go out again, its notification still opens the session, and a
 * send under way can still release its claim by id. The stamp itself is never
 * read here, so a claim landing before the batch is kept like an earlier one.
 *
 * Only rows whose reminder may have gone out are looked up: none, no read.
 * `removed` is the rebuild's own DELETE condition. Where two stored rows share
 * the start (one was moved there), the reminded one is kept, the other removed.
 */
export async function keepRemindedRows(
  rows: readonly PlannedRow[],
  removed: SQL | undefined,
  now: Date,
): Promise<{ kept: KeptRow[]; inserts: PlannedRow[] }> {
  const starts = rows.flatMap((row) =>
    row.startAt && mayBeReminded(row, now) ? [row.startAt] : [],
  )
  if (starts.length === 0) return { kept: [], inserts: [...rows] }
  const stored = await db
    .select({
      id: events.id,
      seriesId: events.seriesId,
      startAt: events.startAt,
      remindMinutesBefore: events.remindMinutesBefore,
    })
    .from(events)
    .where(and(removed, inArray(events.startAt, starts)))
    // Ascending puts the nulls last, so a reminded row comes first.
    .orderBy(asc(events.reminderSentAt))
  const idBySlot = new Map(stored.toReversed().map((row) => [slotKey(row), row.id]))
  const kept: KeptRow[] = []
  const inserts: PlannedRow[] = []
  for (const row of rows) {
    const id = mayBeReminded(row, now) ? idBySlot.get(slotKey(row)) : undefined
    if (id === undefined) inserts.push(row)
    else kept.push({ id, row })
  }
  return { kept, inserts }
}

/** What a kept row's UPDATE sets: the planned values, never the reminder stamp. */
export function rewrittenRow(row: PlannedRow, now: Date) {
  return { ...row, allDay: false, updatedAt: now }
}
