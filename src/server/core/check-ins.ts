import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, events } from '@/db/schema'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { SESSION_CHECK_IN_ERROR, saveDayCheckInSchema, wholeEventResults } from '@/lib/day-check-in'

// The day check-in core (cybond-specs#37, docs/agents/mcp-core.md). A PLAIN
// module, never 'use server' and never client-reachable: the function takes
// the caller's `userId` as an argument, so it must only be called with an id
// already derived from a verified identity (`auth()` in the wrapper in
// src/server/actions/day-reflection.ts). The strict parse, the session
// check-in guard and revalidation live here, so every caller shares one write
// path. tests/unit/server-core-boundary.test.ts enforces the boundary.

export type SaveDayCheckInResult = { data: { savedAt: string } } | { error: unknown }

const SAVE_FAILED = 'Failed to save check-in'
export const EVENT_NOT_FOUND = 'Event not found'
export const EVENT_HAS_NO_TIME = 'This event has no time'

async function updateStatus(
  userId: string,
  ids: readonly string[],
  status: 'completed' | 'pending',
  now: Date,
): Promise<void> {
  if (ids.length === 0) return
  await db
    .update(events)
    .set({ status, updatedAt: now })
    .where(and(eq(events.userId, userId), inArray(events.id, [...ids])))
}

/**
 * Saves "did / didn't" (and an optional note) for some of `userId`'s events,
 * one route-less whole-event `check_ins` row each. All or nothing on refusal:
 * an event that is missing (or someone else's), untimed, or answered by a
 * session check-in refuses the whole save. Every failure is `{ error }`, never
 * a throw.
 */
export async function saveDayCheckInFor(
  userId: string,
  input: unknown,
): Promise<SaveDayCheckInResult> {
  const parsed = saveDayCheckInSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { entries } = parsed.data
  const ids = entries.map((e) => e.eventId)
  const now = new Date()

  try {
    const rows = await db
      .select({ id: events.id, seriesId: events.seriesId, startAt: events.startAt })
      .from(events)
      .where(and(eq(events.userId, userId), inArray(events.id, ids)))
    const byId = new Map(rows.map((r) => [r.id, r]))
    if (ids.some((id) => !byId.has(id))) return { error: EVENT_NOT_FOUND }
    // occurred_at is NOT NULL and keys the weekly measure: an untimed event has no week.
    if (rows.some((r) => r.startAt === null)) return { error: EVENT_HAS_NO_TIME }

    const sessionRows = await db
      .select({ eventId: checkIns.eventId })
      .from(checkIns)
      .where(
        and(
          eq(checkIns.userId, userId),
          inArray(checkIns.eventId, ids),
          isNotNull(checkIns.routeId),
        ),
      )
    if (sessionRows.length > 0) return { error: SESSION_CHECK_IN_ERROR }

    const written = await db
      .insert(checkIns)
      .values(
        entries.map((entry) => {
          const event = byId.get(entry.eventId)!
          return {
            userId,
            eventId: entry.eventId,
            seriesId: event.seriesId,
            routeId: null,
            occurredAt: event.startAt!,
            results: wholeEventResults(entry.answer, entry.note),
            createdAt: now,
            updatedAt: now,
          }
        }),
      )
      .onConflictDoUpdate({
        target: checkIns.eventId,
        set: {
          seriesId: sql.raw('excluded.series_id'),
          occurredAt: sql.raw('excluded.occurred_at'),
          results: sql.raw('excluded.results'),
          updatedAt: now,
        },
        // Only the caller's own day rows: a session check-in (with a route)
        // that landed after the read above is skipped, and the count catches it.
        setWhere: and(eq(checkIns.userId, userId), isNull(checkIns.routeId)),
      })
      .returning({ id: checkIns.id })
    if (written.length !== entries.length) return { error: SAVE_FAILED }

    // Same rule as saveCheckIn: did → completed, didn't → pending. neon-http has
    // no transactions; a re-save repairs a status update that failed here.
    const did = entries.filter((e) => e.answer === 'did').map((e) => e.eventId)
    const didnt = entries.filter((e) => e.answer === 'didnt').map((e) => e.eventId)
    await updateStatus(userId, did, 'completed', now)
    await updateStatus(userId, didnt, 'pending', now)
  } catch (error) {
    // The name only: a driver error holds the statement and its bound values, a note included.
    logger.error({ userId, errorName: errorName(error) }, 'saveDayCheckIn failed')
    return { error: SAVE_FAILED }
  }

  revalidatePath('/reflections')
  revalidatePath('/calendar')
  revalidatePath('/events')
  return { data: { savedAt: now.toISOString() } }
}
