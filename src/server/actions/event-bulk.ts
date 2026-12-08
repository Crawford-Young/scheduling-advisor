'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@/db'
import { events } from '@/db/schema'
import { logger } from '@/lib/logger'
import { deleteEventsSchema, editEventsSchema, moveEventsSchema } from '@/lib/schemas/event-bulk'
import { updateSeriesOccurrencesFor, type SeriesEditResult } from '@/server/core/series-edit'
import { sessionUserId } from '@/server/session-user'

// The calendar's multi-select and drag actions (cybond-specs#19). Every export
// is a client-callable POST: identity comes only from auth() inside (through
// sessionUserId), and every read and write is scoped to the session user. Cy
// never calls these: its tools go through updateEvent/deleteEvent behind
// refuseFixed. "All in series" is a thin wrapper over the shared core
// (src/server/core/series-edit.ts, cybond-specs#37).

type EventRow = (typeof events)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']
type Result<T> = { data: T } | { error: unknown }

interface StoredRow {
  readonly id: string
  readonly fixed: boolean
  readonly startAt: Date | null
}

const NOT_FOUND = 'Not found'
const FIXED_EVENT_ERROR = 'This event is fixed'

// Reads the rows by id AND user. Every id must be the caller's (all or
// nothing), and a fixed row needs `allowFixed`: the person confirmed it.
async function ownedRows(
  userId: string,
  ids: readonly string[],
  allowFixed: boolean | undefined,
): Promise<readonly StoredRow[] | { error: string }> {
  const rows = await db
    .select({ id: events.id, fixed: events.fixed, startAt: events.startAt })
    .from(events)
    .where(and(eq(events.userId, userId), inArray(events.id, [...ids])))
  if (rows.length !== ids.length) return { error: NOT_FOUND }
  if (allowFixed !== true && rows.some((r) => r.fixed)) return { error: FIXED_EVENT_ERROR }
  return rows
}

function revalidateCalendar(): void {
  revalidatePath('/calendar')
  revalidatePath('/events')
}

/**
 * Moves or resizes events (a drag, a group drag, the toolbar's Move to…).
 * One update per row (neon-http has no transactions); a moved start re-arms
 * the reminder, as updateEvent does.
 */
export async function moveEvents(input: unknown): Promise<Result<EventRow[]>> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = moveEventsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { moves, allowFixed } = parsed.data
  const rows = await ownedRows(
    userId,
    moves.map((m) => m.id),
    allowFixed,
  )
  if ('error' in rows) return rows

  const updated: EventRow[] = []
  for (const move of moves) {
    const startAt = new Date(move.startAt)
    const current = rows.find((r) => r.id === move.id)
    const values: Partial<EventInsert> = {
      startAt,
      endAt: new Date(move.endAt),
      updatedAt: new Date(),
    }
    if (current?.startAt?.getTime() !== startAt.getTime()) values.reminderSentAt = null
    const [row] = await db
      .update(events)
      .set(values)
      .where(and(eq(events.id, move.id), eq(events.userId, userId)))
      .returning()
    if (!row) return { error: NOT_FOUND }
    updated.push(row)
  }

  revalidateCalendar()
  logger.info({ userId, count: updated.length }, 'Events moved')
  return { data: updated }
}

/** Deletes the selected events in one statement. */
export async function deleteEvents(input: unknown): Promise<Result<{ count: number }>> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = deleteEventsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { ids, allowFixed } = parsed.data
  const rows = await ownedRows(userId, ids, allowFixed)
  if ('error' in rows) return rows

  const deleted = await db
    .delete(events)
    .where(and(eq(events.userId, userId), inArray(events.id, ids)))
    .returning({ id: events.id })

  revalidateCalendar()
  logger.info({ userId, count: deleted.length }, 'Events deleted')
  return { data: { count: deleted.length } }
}

/** "All in series": the wrapper over updateSeriesOccurrencesFor (src/server/core/series-edit.ts). */
export async function updateSeriesOccurrences(input: unknown): Promise<SeriesEditResult> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  return updateSeriesOccurrencesFor(userId, input)
}

/** Applies the same colour / visibility / fixed patch to every selected event. */
export async function editEvents(input: unknown): Promise<Result<EventRow[]>> {
  const userId = await sessionUserId()
  if (typeof userId !== 'string') return userId
  const parsed = editEventsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { ids, patch, allowFixed } = parsed.data
  const rows = await ownedRows(userId, ids, allowFixed)
  if ('error' in rows) return rows

  const updated = await db
    .update(events)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(events.userId, userId), inArray(events.id, ids)))
    .returning()

  revalidateCalendar()
  logger.info({ userId, count: updated.length }, 'Events edited')
  return { data: updated }
}
