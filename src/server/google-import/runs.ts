// Rounds of Google calendar syncs (cybond-specs#44): the scheduled job's and
// one person's "Sync now". Plain server-only, never 'use server' and never
// client-reachable: `syncUserCalendars` takes the caller's `userId`, and the
// job's read is the one cross-person read of the import tables, for the job only.
import { and, asc, desc, eq, exists, isNotNull, sql } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, googleImportCalendars } from '@/db/schema'
import type { GoogleSyncTally } from '@/lib/google-import'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { syncGoogleCalendar } from '@/server/google-import/sync'

/** The most calendars one scheduled run syncs; the stalest go first, so the rest go next run. */
export const MAX_SCHEDULED_SYNCS = 200
/** The most of one person's selected calendars a "Sync now" syncs. */
export const MAX_SYNC_NOW_CALENDARS = 20

interface Target {
  readonly userId: string
  readonly calendarId: string
}

type Clock = () => Date

const wallClock: Clock = () => new Date()

/**
 * Syncs each calendar in turn, never two at once, each at its own `now`. A
 * thrown run (its claim or release failed) counts as failed and the round goes
 * on. Logs carry the internal user id and the error's class name, never the
 * calendar id (the primary calendar's is the person's address).
 */
async function syncEach(targets: readonly Target[], clock: Clock): Promise<GoogleSyncTally> {
  let synced = 0
  let failed = 0
  let skipped = 0
  let lostLease = 0
  for (const { userId, calendarId } of targets) {
    try {
      const outcome = await syncGoogleCalendar(userId, calendarId, clock())
      if (outcome.kind === 'synced') synced += 1
      else if (outcome.kind === 'failed') failed += 1
      else if (outcome.kind === 'lost-lease') lostLease += 1
      else skipped += 1
    } catch (err) {
      failed += 1
      logger.error({ userId, errorName: errorName(err) }, 'Google calendar sync threw')
    }
  }
  return { synced, failed, skipped, lostLease }
}

/**
 * The scheduled job's round: the selected calendars of people who still hold
 * a Google grant, healthy ones before those with a `last_error`, each group
 * stalest first (never synced first), at most `MAX_SCHEDULED_SYNCS`.
 * A grant without the import scopes reaches the engine, which records it as a
 * `list` failure on the calendar.
 */
export async function syncDueCalendars(clock: Clock = wallClock): Promise<GoogleSyncTally> {
  const targets = await db
    .select({ userId: googleImportCalendars.userId, calendarId: googleImportCalendars.calendarId })
    .from(googleImportCalendars)
    .where(
      and(
        eq(googleImportCalendars.selected, true),
        exists(
          db
            .select({ one: sql`1` })
            .from(accounts)
            .where(
              and(
                eq(accounts.userId, googleImportCalendars.userId),
                eq(accounts.provider, 'google'),
                isNotNull(accounts.refresh_token),
              ),
            ),
        ),
      ),
    )
    // Healthy calendars first: one that keeps failing (and so stays stale) never starves them.
    .orderBy(
      sql`${googleImportCalendars.lastError} is not null`,
      sql`${googleImportCalendars.lastSyncedAt} asc nulls first`,
    )
    .limit(MAX_SCHEDULED_SYNCS)
  return syncEach(targets, clock)
}

/** "Sync now": `userId`'s own selected calendars, primary first, at most `MAX_SYNC_NOW_CALENDARS`. */
export async function syncUserCalendars(
  userId: string,
  clock: Clock = wallClock,
): Promise<GoogleSyncTally> {
  const targets = await db
    .select({ userId: googleImportCalendars.userId, calendarId: googleImportCalendars.calendarId })
    .from(googleImportCalendars)
    .where(and(eq(googleImportCalendars.userId, userId), eq(googleImportCalendars.selected, true)))
    .orderBy(desc(googleImportCalendars.isPrimary), asc(googleImportCalendars.calendarId))
    .limit(MAX_SYNC_NOW_CALENDARS)
  return syncEach(targets, clock)
}
