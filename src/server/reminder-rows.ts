import { and, asc, inArray, type SQL } from 'drizzle-orm'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { events } from '@/db/schema'
import { BASE_SLOT } from '@/lib/schemas/series-variants'
import { sessionAtStart } from '@/lib/series-match'
import { rearmedReminderSentAt } from '@/server/reminder-rearm'

// A plain server-only module, never 'use server' and never client-reachable:
// its callers pass the condition that scopes every row to its owner.

/** A row a rebuild is about to insert. */
export type PlannedRow = typeof events.$inferInsert

/** The stored row a planned one is written over. */
export interface KeptRow {
  readonly id: string
  /** The title it had when looked up. */
  readonly title: string
  readonly row: PlannedRow
}

/** A rebuild's planned rows, by how its batch writes each. */
export interface RowSplit {
  readonly kept: readonly KeptRow[]
  readonly inserts: readonly PlannedRow[]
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
 * same lead stays the same row, matched as the plan pairs them (`sessionAtStart`):
 * one of the same time of day (`seriesSlot`), else one of a time in
 * `rebuiltSlots`, which takes the planned one's number, never one of a time the
 * rebuild leaves alone (cybond-specs#58). It keeps its id, and so its
 * `reminder_sent_at`: a reminder already pushed does not go out again, its
 * notification still opens the session, and a send under way can still release
 * its claim by id. The stamp is never read into the plan, so a claim landing
 * before the batch is kept like an earlier one.
 *
 * Only rows whose reminder may have gone out are looked up: none, no read.
 * `among` says whose rows. It leaves out a row the caller's own batch moves or
 * deletes by id: the plan fills the start that row leaves. It never leaves out
 * another for being fixed, linked, completed or checked in: the plan holds the
 * slot of any it saw so, so one matched here became so since, and leaving it out
 * would insert a second row beside it. The caller's UPDATE carries its DELETE's
 * condition, so such a row stays as it is, alone; so does one that leaves the
 * series after this lookup, with no occurrence of the series at its start.
 * Where two stored rows share the start (one was moved there), the reminded one
 * is kept, the other removed.
 */
export async function keepRemindedRows(
  rows: readonly PlannedRow[],
  among: SQL | undefined,
  now: Date,
  rebuiltSlots: ReadonlySet<number> = new Set(),
): Promise<RowSplit> {
  const starts = rows.flatMap((row) =>
    row.startAt && mayBeReminded(row, now) ? [row.startAt] : [],
  )
  if (starts.length === 0) return { kept: [], inserts: rows }
  const stored = await db
    .select({
      id: events.id,
      seriesId: events.seriesId,
      startAt: events.startAt,
      remindMinutesBefore: events.remindMinutesBefore,
      seriesSlot: events.seriesSlot,
      title: events.title,
    })
    .from(events)
    .where(and(among, inArray(events.startAt, starts)))
    // Ascending puts the nulls last, so a reminded row comes first.
    .orderBy(asc(events.reminderSentAt))
  const taken = new Set<string>()
  const kept: KeptRow[] = []
  const inserts: PlannedRow[] = []
  for (const row of rows) {
    // A row with no lead is never matched: the calendar sync's own (an RDATE, an
    // override) carries the id its link names, so it must be inserted.
    const slot = row.seriesSlot ?? BASE_SLOT
    const startAtMs = row.startAt?.getTime() ?? 0
    const there = mayBeReminded(row, now)
      ? stored
          .filter(
            (old) =>
              !taken.has(old.id) &&
              slotKey(old) === slotKey(row) &&
              (old.seriesSlot === slot || rebuiltSlots.has(old.seriesSlot)),
          )
          .map((old) => ({ id: old.id, slot: old.seriesSlot, startAtMs, title: old.title }))
      : []
    const match = sessionAtStart(there, { slot, startAtMs })
    if (match === undefined) {
      inserts.push(row)
      continue
    }
    taken.add(match.id)
    kept.push({ id: match.id, title: match.title, row })
  }
  return { kept, inserts }
}

/**
 * What a kept row's UPDATE sets: all a fresh insert would, but the reminder stamp
 * stays while the row still stands at the planned start. One moved since the
 * lookup is put back re-armed: what was pushed was its other start.
 */
export function rewrittenRow(row: PlannedRow, now: Date): PgUpdateSetSource<typeof events> {
  return {
    ...row,
    allDay: false,
    seriesSlot: row.seriesSlot ?? BASE_SLOT,
    reminderSentAt: rearmedReminderSentAt(events.startAt, row.startAt),
    // It stands where the rule put it.
    movedFromAt: null,
    updatedAt: now,
  }
}
