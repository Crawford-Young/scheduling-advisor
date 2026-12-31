'use server'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import { conversations, eventSeries, events, messages } from '@/db/schema'
import { and, desc, eq, gt, ilike, isNotNull, isNull, not, or, sql } from 'drizzle-orm'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { globalSearchSchema, type GlobalSearchData } from '@/lib/schemas/search'
import { isUnusedWalk } from '@/server/queries/walk-chats'
import { escapeLikePattern, searchUsers, type UserSearchResult } from '@/server/queries/profile'

const GROUP_RESULT_LIMIT = 8

interface SearchFound {
  readonly data: GlobalSearchData
}
interface UsersFound {
  readonly data: readonly UserSearchResult[]
}
interface Failure {
  readonly error: unknown
}
type GlobalSearchResult = SearchFound | Failure
type UserSearchActionResult = UsersFound | Failure

export async function globalSearch(input: unknown): Promise<GlobalSearchResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Too many requests' }
  const parsed = globalSearchSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const userId = session.user.id
  const pattern = `%${escapeLikePattern(parsed.data.query)}%`
  const now = new Date()

  const [eventRows, habitRows, reflectionRows] = await Promise.all([
    db
      .select({
        id: events.id,
        title: events.title,
        startAt: events.startAt,
        endAt: events.endAt,
        allDay: events.allDay,
        location: events.location,
      })
      .from(events)
      .where(
        and(
          eq(events.userId, userId),
          or(
            ilike(events.title, pattern),
            ilike(events.description, pattern),
            ilike(events.location, pattern),
          ),
        ),
      )
      .orderBy(
        sql`${events.startAt} IS NULL`,
        sql`${events.startAt} < ${now}`,
        sql`ABS(EXTRACT(EPOCH FROM (${events.startAt} - ${now})))`,
      )
      .limit(GROUP_RESULT_LIMIT),
    // Habits are tracked series; a result deep-links to /events?edit=<seriesId>.
    // A series merged into another is found only as that one (cybond-specs#57).
    db
      .select({ id: eventSeries.id, title: eventSeries.title })
      .from(eventSeries)
      .where(
        and(
          eq(eventSeries.userId, userId),
          eq(eventSeries.tracked, true),
          isNull(eventSeries.mergedIntoId),
          or(ilike(eventSeries.title, pattern), ilike(eventSeries.description, pattern)),
        ),
      )
      .orderBy(eventSeries.title)
      .limit(GROUP_RESULT_LIMIT),
    db
      .select({ id: conversations.id, title: conversations.title })
      .from(conversations)
      .where(
        and(
          eq(conversations.userId, userId),
          isNull(conversations.deletedAt),
          gt(conversations.expiresAt, now),
          isNotNull(conversations.title),
          ilike(conversations.title, pattern),
          // Opened and never used (a check-in is titled as it opens, #1167).
          sql`exists (select 1 from ${messages} where ${messages.conversationId} = ${conversations.id})`,
          // As in the chat list: a walk-through nobody wrote in is not shown.
          not(isUnusedWalk()),
        ),
      )
      .orderBy(desc(conversations.updatedAt))
      .limit(GROUP_RESULT_LIMIT),
  ])

  return {
    data: {
      events: eventRows,
      habits: habitRows,
      // conversations.title is nullable in the schema; isNotNull(...) above
      // guarantees every row here has a real title (mirrors searchUsers'
      // `username: row.username as string` pattern in profile.ts).
      reflections: reflectionRows.map((row) => ({ id: row.id, title: row.title as string })),
    },
  }
}

export async function searchUsersGlobal(input: unknown): Promise<UserSearchActionResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return { error: 'Too many requests' }
  const parsed = globalSearchSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  return {
    data: await searchUsers(session.user.id, parsed.data.query, {
      excludeSelf: parsed.data.excludeSelf === true,
    }),
  }
}
