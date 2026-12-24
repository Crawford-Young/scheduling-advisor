import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events } from '@/db/schema'
import { resolveExerciseBlock } from '@/lib/session-plan-format'
import type { SessionPlan } from '@/lib/schemas/session-plan'
import { replacedBySeriesEdit } from '@/server/series-replaced'

// `events.id` is a Postgres uuid. `z.guid()` accepts any 8-4-4-4-12 hex id —
// the same canonical form the column accepts — so a malformed URL segment is
// rejected here instead of raising a driver error.
const eventIdSchema = z.guid()

/** What the session page shows. Built field by field; never a spread row. */
export interface SessionView {
  readonly id: string
  readonly title: string
  readonly description: string | null
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  /** Fixed (cybond-specs#9): the owner's own flag, shown as the lock in the header. */
  readonly fixed: boolean
  readonly plan: SessionPlan | null
  /** A later change to its series' time, days, length or end date would replace this session. */
  readonly replacedBySeriesEdit: boolean
}

/**
 * The caller's own event plus its session plan (the event's own exercise
 * block; no series fallback). Owner-only: identity comes from `auth()` here,
 * and the row must match both the id and the session user. Returns null when
 * unauthenticated, for a malformed id, or when the event is not the caller's.
 * Plain module, not `'use server'` — called from the page's server body only.
 */
export async function getSessionForEvent(eventId: string): Promise<SessionView | null> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return null

  const parsed = eventIdSchema.safeParse(eventId)
  if (!parsed.success) return null

  const [row] = await db
    .select({
      id: events.id,
      title: events.title,
      description: events.description,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      fixed: events.fixed,
      details: events.details,
      replacedBySeriesEdit: replacedBySeriesEdit(new Date()),
    })
    .from(events)
    .where(and(eq(events.id, parsed.data), eq(events.userId, userId)))
    .limit(1)
  if (row === undefined) return null

  return {
    id: row.id,
    title: row.title,
    description: row.description,
    startAt: row.startAt,
    endAt: row.endAt,
    allDay: row.allDay,
    fixed: row.fixed,
    plan: resolveExerciseBlock(row.details)?.plan ?? null,
    replacedBySeriesEdit: row.replacedBySeriesEdit,
  }
}
