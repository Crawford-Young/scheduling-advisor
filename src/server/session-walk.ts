import { createHash } from 'node:crypto'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { checkIns, events } from '@/db/schema'
import { SESSION_LINK_ROLE } from '@/lib/chat/session-link'
import type { SessionWalk } from '@/lib/chat/session-walk'
import { resolveExerciseBlock } from '@/lib/session-plan-format'

// The reads behind "Walk me through it" (cybond-specs#5). Plain server module,
// never 'use server': each function takes the userId its caller got from
// auth(), and every read of a session binds it.

const eventIdSchema = z.guid()

/**
 * The caller's own session as it is now, or null when it is gone, malformed or
 * not theirs. Any check-in row on it counts, a day check-in included: the
 * walk never writes over an answer already given.
 */
export async function readSessionWalk(
  userId: string,
  eventId: string,
): Promise<SessionWalk | null> {
  const parsedId = eventIdSchema.safeParse(eventId)
  if (!parsedId.success) return null
  const [row] = await db
    .select({
      title: events.title,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      details: events.details,
      checkInId: checkIns.id,
    })
    .from(events)
    .leftJoin(checkIns, eq(checkIns.eventId, events.id))
    .where(and(eq(events.id, parsedId.data), eq(events.userId, userId)))
    .limit(1)
  if (row === undefined) return null
  const plan = resolveExerciseBlock(row.details)?.plan ?? null
  return {
    eventId: parsedId.data,
    title: row.title,
    startAt: row.startAt,
    endAt: row.endAt,
    allDay: row.allDay,
    plan,
    planVersion: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
    checkedIn: row.checkInId !== null,
  }
}

/**
 * The event id a conversation was opened for, as a column of a query on
 * `conversations`; null for an ordinary chat. It binds no user itself: the
 * query it is part of must match the conversation to its owner. Table and
 * columns are written out because a single-table select prints a column with
 * no table, and `id` would then name the inner table's.
 */
export function sessionLinkOf(conversationId: string): SQL<string | null> {
  return sql<
    string | null
  >`(select link.content #>> '{}' from messages link where link.conversation_id = ${conversationId} and link.role = ${SESSION_LINK_ROLE} order by link.created_at limit 1)`
}
