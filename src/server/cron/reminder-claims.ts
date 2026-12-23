import 'server-only'
import {
  and,
  asc,
  eq,
  exists,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  notExists,
  sql,
  type SQL,
} from 'drizzle-orm'
import { db } from '@/db'
import { calendarPrefs, checkIns, events, pushSubscriptions, users } from '@/db/schema'
import { MAX_REMIND_MINUTES_BEFORE } from '@/lib/session-reminders'
import type { PushSubscriptionData } from '@/server/services/interfaces/notification'
import { MARKER_TTL_MS } from './reminder-gate'

// The reminder sender's statements (cybond-specs#5). These read and stamp
// events across every person, for the cron run only: a title goes to its
// owner's own devices and nowhere else.

const MS_PER_MINUTE = 60_000
/** A reminder this long past the start is no use any more, and is never sent. */
export const REMINDER_CUTOFF_MINUTES = 10
/** Events one run claims; the rest stay due for the next run. */
export const REMINDER_BATCH_SIZE = 100

export interface ClaimedReminder {
  readonly id: string
  readonly userId: string
  readonly title: string
  readonly startAt: Date
  readonly endAt: Date
}

export interface ReminderDevice extends Readonly<PushSubscriptionData> {
  readonly userId: string
  readonly timeZone: string
  readonly use24h: boolean
}

type StandingSend = Pick<ClaimedReminder, 'id'> & Pick<ReminderDevice, 'endpoint'>

function plusMinutes(at: Date, minutes: number): Date {
  return new Date(at.getTime() + minutes * MS_PER_MINUTE)
}

/** The last moment a reminder may still arrive: the cutoff, or the end when that is sooner. */
export function reminderCutoff({
  startAt,
  endAt,
}: Pick<ClaimedReminder, 'startAt' | 'endAt'>): Date {
  return new Date(
    Math.min(plusMinutes(startAt, REMINDER_CUTOFF_MINUTES).getTime(), endAt.getTime()),
  )
}

const opensAt = sql`${events.startAt} - ${events.remindMinutesBefore} * interval '1 minute'`

/** Timed events with a lead, by start: the rows and the range `events_push_due_idx` serves. */
function startsWithin(now: Date, latestStart: Date): SQL | undefined {
  return and(
    eq(events.allDay, false),
    isNotNull(events.remindMinutesBefore),
    gt(events.startAt, plusMinutes(now, -REMINDER_CUTOFF_MINUTES)),
    lte(events.startAt, latestStart),
  )
}

/** The latest start a claim made at `now` can reach. */
function latestClaimedStart(now: Date): Date {
  return plusMinutes(now, MAX_REMIND_MINUTES_BEFORE)
}

/**
 * An event still waiting for its push, whether or not its window has opened:
 * `isReminderDue` (src/lib/session-reminders.ts) without the window, plus not
 * reminded yet and not past the cutoff. `start_at` is bounded on both sides, so
 * an index on it can serve the read.
 */
function awaitsReminder(now: Date, latestStart: Date): SQL | undefined {
  return and(
    isNull(events.reminderSentAt),
    eq(events.status, 'pending'),
    startsWithin(now, latestStart),
    gt(events.endAt, now),
  )
}

/** Reminders on, at least one device, and no check-in yet. */
function ownerWantsReminder(): SQL | undefined {
  return and(
    exists(
      db
        .select({ one: sql`1` })
        .from(calendarPrefs)
        .where(
          and(eq(calendarPrefs.userId, events.userId), eq(calendarPrefs.remindersEnabled, true)),
        ),
    ),
    exists(
      db
        .select({ one: sql`1` })
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.userId, events.userId)),
    ),
    notExists(
      db
        .select({ one: sql`1` })
        .from(checkIns)
        .where(eq(checkIns.eventId, events.id)),
    ),
  )
}

/**
 * Stamps the oldest due events with `now` and returns the ones this run got.
 * One statement: where two runs overlap, the second waits on the row, then
 * checks the outer conditions again on what the first left, and takes nothing.
 */
export async function claimDueReminders(now: Date): Promise<readonly ClaimedReminder[]> {
  const due = and(awaitsReminder(now, latestClaimedStart(now)), lte(opensAt, now))
  const batch = db
    .select({ id: events.id })
    .from(events)
    .where(and(due, ownerWantsReminder()))
    .orderBy(asc(events.startAt))
    .limit(REMINDER_BATCH_SIZE)
  const rows = await db
    .update(events)
    .set({ reminderSentAt: now })
    .where(and(inArray(events.id, batch), due))
    .returning({
      id: events.id,
      userId: events.userId,
      title: events.title,
      startAt: events.startAt,
      endAt: events.endAt,
    })
  return rows.flatMap(({ startAt, endAt, ...row }) =>
    startAt && endAt ? [{ ...row, startAt, endAt }] : [],
  )
}

/**
 * When the next reminder falls due, as far ahead as a marker can live; null
 * when none does. In the past when this run left due events behind.
 */
export async function nextReminderDue(now: Date): Promise<Date | null> {
  const markerEnd = new Date(now.getTime() + MARKER_TTL_MS)
  const [row] = await db
    .select({ next: sql<Date | null>`min(${opensAt})`.mapWith(events.startAt) })
    .from(events)
    .where(
      and(
        awaitsReminder(now, plusMinutes(markerEnd, MAX_REMIND_MINUTES_BEFORE)),
        lte(opensAt, markerEnd),
        ownerWantsReminder(),
      ),
    )
  return row?.next ?? null
}

/** Every device of these people, with the zone and clock format its owner has stored. */
export async function reminderDevices(
  userIds: readonly string[],
): Promise<readonly ReminderDevice[]> {
  if (userIds.length === 0) return []
  return db
    .select({
      userId: pushSubscriptions.userId,
      endpoint: pushSubscriptions.endpoint,
      p256dh: pushSubscriptions.p256dh,
      auth: pushSubscriptions.auth,
      timeZone: users.timezone,
      use24h: calendarPrefs.use24h,
    })
    .from(pushSubscriptions)
    .innerJoin(users, eq(users.id, pushSubscriptions.userId))
    .innerJoin(calendarPrefs, eq(calendarPrefs.userId, pushSubscriptions.userId))
    .where(inArray(pushSubscriptions.userId, [...new Set(userIds)]))
}

/**
 * Which sends of the run that claimed with `stamp` still stand, by event and
 * endpoint: the event is there, pending and still that run's claim (a move
 * clears the stamp), its owner still wants it, and the device is still theirs.
 */
export async function standingSends(
  ids: readonly string[],
  stamp: Date,
): Promise<readonly StandingSend[]> {
  return db
    .select({ id: events.id, endpoint: pushSubscriptions.endpoint })
    .from(events)
    .innerJoin(pushSubscriptions, eq(pushSubscriptions.userId, events.userId))
    .where(
      and(
        inArray(events.id, [...ids]),
        eq(events.reminderSentAt, stamp),
        eq(events.status, 'pending'),
        ownerWantsReminder(),
      ),
    )
}

/**
 * Gives claims back, so a later run tries again; answers how many. Only where
 * the stamp is still `stamp`: a move clears it, and another run may have
 * claimed since. The stamp is a JS Date written as such, never `now()`, so
 * Postgres holds no microseconds that would make the comparison miss.
 */
export async function releaseReminders(ids: readonly string[], stamp: Date): Promise<number> {
  if (ids.length === 0) return 0
  return clearStamp(inArray(events.id, [...ids]), stamp)
}

/**
 * The same for a claim whose answer was lost, so its ids are not known: every
 * event that holds `stamp`, looked for where the claim looked.
 */
export async function releaseStamped(stamp: Date): Promise<number> {
  return clearStamp(startsWithin(stamp, latestClaimedStart(stamp)), stamp)
}

async function clearStamp(among: SQL | undefined, stamp: Date): Promise<number> {
  const rows = await db
    .update(events)
    .set({ reminderSentAt: null })
    .where(and(among, eq(events.reminderSentAt, stamp)))
    .returning({ id: events.id })
  return rows.length
}
