import { createHash } from 'node:crypto'
import { and, desc, eq, gt, isNull, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { checkIns, conversations, events } from '@/db/schema'
import { SESSION_LINK_ROLE } from '@/lib/chat/session-link'
import type { SessionWalk, WalkOfChat } from '@/lib/chat/session-walk'
import { resolveExerciseBlock } from '@/lib/session-plan-format'
import { isUsedChat } from '@/server/queries/walk-chats'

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
      seriesId: events.seriesId,
      checkInId: checkIns.id,
    })
    .from(events)
    .leftJoin(checkIns, eq(checkIns.eventId, events.id))
    .where(and(eq(events.id, parsedId.data), eq(events.userId, userId)))
    .limit(1)
  if (row === undefined) return null
  const block = resolveExerciseBlock(row.details)
  const plan = block?.plan ?? null
  return {
    eventId: parsedId.data,
    title: row.title,
    startAt: row.startAt,
    endAt: row.endAt,
    allDay: row.allDay,
    plan,
    planVersion: createHash('sha256').update(JSON.stringify(plan)).digest('hex'),
    ownPlan: row.seriesId === null || block?.ownPlan === true,
    inSeries: row.seriesId !== null,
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
export function sessionLinkOf(conversationId: string | SQL): SQL<string | null> {
  return sql<
    string | null
  >`(select link.content #>> '{}' from messages link where link.conversation_id = ${conversationId} and link.role = ${SESSION_LINK_ROLE} order by link.created_at limit 1)`
}

/**
 * The session one of the caller's own chats was opened for, and whether it is
 * checked in now; null for any other chat, or once the session is gone.
 */
export async function readWalkOfChat(
  userId: string,
  conversationId: string,
): Promise<WalkOfChat | null> {
  const [chat] = await db
    .select({ eventId: sessionLinkOf(conversationId) })
    .from(conversations)
    .where(and(eq(conversations.id, conversationId), eq(conversations.userId, userId)))
    .limit(1)
  if (chat === undefined || chat.eventId === null) return null
  const walk = await readSessionWalk(userId, chat.eventId)
  return walk && { eventId: walk.eventId, checkedIn: walk.checkedIn }
}

/** A walk-through the caller already has for a session. */
export interface WalkChat {
  readonly id: string
  /** Whether anyone wrote in it yet. */
  readonly used: boolean
}

/**
 * The caller's own live walk-through for one session, so a second tap goes back
 * to it: one they wrote in before an unused one, then the newest.
 */
export async function findWalkChat(userId: string, eventId: string): Promise<WalkChat | null> {
  const [chat] = await db
    .select({ id: conversations.id, used: isUsedChat() })
    .from(conversations)
    .where(
      and(
        eq(conversations.userId, userId),
        isNull(conversations.deletedAt),
        gt(conversations.expiresAt, new Date()),
        sql`${sessionLinkOf(sql`conversations.id`)} = ${eventId}`,
      ),
    )
    .orderBy(desc(isUsedChat()), desc(conversations.updatedAt))
    .limit(1)
  return chat ?? null
}
