import { and, asc, eq, gt, isNotNull, isNull, lte, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { calendarPrefs, checkIns, events } from '@/db/schema'
import {
  MAX_REMIND_MINUTES_BEFORE,
  isReminderDue,
  toDueReminder,
  type DueReminder,
} from '@/lib/session-reminders'

/**
 * At most this many rows per read. The shell shows one card at a time, but
 * rows this device already dismissed still count here (dismissals live only
 * in the browser), so the cap leaves room for those.
 */
export const MAX_DUE_REMINDERS = 10

const MS_PER_MINUTE = 60_000

/**
 * The session user's due in-app reminders (cybond-specs#5, phase A). Plain
 * module, never `'use server'`: identity comes from `auth()` here, and the
 * client reaches it only through `GET /api/reminders/due`, which takes no input.
 *
 * SQL keeps the session user's own rows with the Reminders switch on
 * (`calendar_prefs.reminders_enabled`), pending, timed (not all-day, a
 * start), with a lead time, not ended, whose own lead window has opened
 * (`start_at - lead <= now`, so a row not yet open never takes a slot), and
 * with no check-in (a done or skipped session). `isReminderDue` re-checks
 * each row as the pure rule. Reads only; `reminder_sent_at` is left for push.
 */
export async function getDueReminders(now: Date = new Date()): Promise<readonly DueReminder[]> {
  const session = await auth()
  const userId = session?.user?.id
  if (!userId) return []

  const horizon = new Date(now.getTime() + MAX_REMIND_MINUTES_BEFORE * MS_PER_MINUTE)
  const rows = await db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      status: events.status,
      remindMinutesBefore: events.remindMinutesBefore,
    })
    .from(events)
    .innerJoin(calendarPrefs, eq(calendarPrefs.userId, events.userId))
    .leftJoin(checkIns, eq(checkIns.eventId, events.id))
    .where(
      and(
        eq(events.userId, userId),
        eq(calendarPrefs.remindersEnabled, true),
        eq(events.status, 'pending'),
        eq(events.allDay, false),
        isNotNull(events.startAt),
        isNotNull(events.remindMinutesBefore),
        lte(events.startAt, horizon),
        lte(sql`${events.startAt} - ${events.remindMinutesBefore} * interval '1 minute'`, now),
        gt(events.endAt, now),
        isNull(checkIns.id),
      ),
    )
    .orderBy(asc(events.startAt))
    .limit(MAX_DUE_REMINDERS)

  const due: DueReminder[] = []
  for (const row of rows) {
    const reminder = isReminderDue(row, now) ? toDueReminder(row) : null
    if (reminder !== null) due.push(reminder)
  }
  return due
}
