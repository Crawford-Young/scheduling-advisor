'use server'
import { reportError } from '@/lib/report-error'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, calendarPrefs, goals } from '@/db/schema'
import { and, eq, ne, lt, isNotNull, sql } from 'drizzle-orm'
import { logger } from '@/lib/logger'

const MS_PER_DAY = 24 * 60 * 60 * 1000

interface ExpiredDeleted {
  readonly data: { readonly deleted: number }
}
interface Failure {
  readonly error: unknown
}
type DeleteExpiredEventsResult = ExpiredDeleted | Failure

/**
 * Deletes the current user's still-pending, UNTRACKED events (`tracked =
 * false`) whose endAt is more than calendarPrefs.ttlDays days in the past.
 * Completed events and every habit occurrence (`tracked = true`) are never
 * touched, and neither is a fixed event (`fixed = true`) or an event an
 * active (unarchived) goal names as its done event. An archived goal's done
 * event is swept like any other. An untracked series' occurrences are
 * eligible like any other untracked event.
 */
export async function deleteExpiredEvents(): Promise<DeleteExpiredEventsResult> {
  const session = await auth()
  if (!session?.user?.id) return { error: 'Unauthorized' }

  const [prefs] = await db
    .select()
    .from(calendarPrefs)
    .where(eq(calendarPrefs.userId, session.user.id))

  if (!prefs || prefs.ttlDays === null) return { data: { deleted: 0 } }

  const cutoff = new Date(Date.now() - prefs.ttlDays * MS_PER_DAY)

  const deleted = await db
    .delete(events)
    .where(
      and(
        eq(events.userId, session.user.id),
        eq(events.tracked, false),
        // A fixed event changes only on the person's own confirmation, so no
        // automatic path deletes one.
        eq(events.fixed, false),
        ne(events.status, 'completed'),
        isNotNull(events.endAt),
        lt(events.endAt, cutoff),
        // An active milestone goal's done event (cybond-specs#39) is never
        // swept: the delete would null `goals.done_event_id` and unlink an
        // undone race, even once the target date has passed. An archived
        // goal's done event loses the exemption (#279, owner ruling).
        sql`NOT EXISTS (SELECT 1 FROM ${goals} WHERE ${goals.doneEventId} = ${events.id} AND ${goals.archivedAt} IS NULL)`,
      ),
    )
    .returning({ id: events.id })

  logger.info({ userId: session.user.id, deleted: deleted.length }, 'Expired events deleted (TTL)')

  return { data: { deleted: deleted.length } }
}

/**
 * Read-path-safe wrapper: never throws. Failures are reported (reportError) so a
 * broken TTL sweep cannot crash a page render.
 */
export async function safeDeleteExpiredEvents(): Promise<void> {
  try {
    await deleteExpiredEvents()
  } catch (err) {
    reportError(err)
  }
}
