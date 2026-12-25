// Rounds of Google calendar syncs (cybond-specs#44): one person's "Sync now",
// a pick's first sync, and the on-read sync that runs when their newest sync is
// over an hour old. Every round is the one bounded loop, `syncEach`.
// Plain server-only, never 'use server' and never client-reachable: all three
// take the caller's `userId` and read only that person's rows.
import { and, asc, count, desc, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { googleImportCalendars } from '@/db/schema'
import {
  SYNC_INTERVAL_MINUTES,
  type GoogleSyncTally,
  type SyncLifetime,
  type SyncNowTally,
} from '@/lib/google-import'
import { importErrorFields } from '@/lib/import-error'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { noteReminderActivity } from '@/lib/redis'
import { collapseDuplicates } from '@/server/google-import/collapse'
import { calendarOf } from '@/server/google-import/provider-sql'
import {
  calendarListOnce,
  syncGoogleCalendar,
  type CalendarListReader,
} from '@/server/google-import/sync'
import { outlookCredentials } from '@/server/outlook/config'

/** The most of one person's selected calendars a "Sync now" syncs. */
export const MAX_SYNC_NOW_CALENDARS = 20
/**
 * The least share of its round's hold a calendar starts with (#407 review): with
 * less left, it waits for a later round (`deferred`), so no run starts on a
 * lease too short to finish.
 */
export const MIN_LEASE_SHARE = 0.5
/**
 * How long before its function can be killed a round's leases end (#407
 * review): a round's deadline is its reader's request start plus that route's
 * `maxDuration`, less this, so a run whose batch reaches the database after its
 * lease ended still has the time to record `LeaseExpired` before the platform
 * kills the function. A run still in a Google call when the function is killed
 * records nothing: its writes are one batch, its leftover lease only counts as
 * an attempt, and its calendar is free again at the deadline, never held for
 * `SYNC_LEASE_MS` (#411).
 */
export const SYNC_DEADLINE_MARGIN_MS = 5_000

const MS_PER_SECOND = 1000
const MS_PER_MINUTE = 60_000
/** A person's calendars are stale once their newest sync is more than this old. */
const STALE_AFTER_MS = SYNC_INTERVAL_MINUTES * MS_PER_MINUTE

interface Target {
  readonly userId: string
  readonly calendarId: string
}

type Clock = () => Date

const wallClock: Clock = () => new Date()

interface Round {
  readonly tally: GoogleSyncTally
  /** Calendars not started: under `MIN_LEASE_SHARE` of the hold was left. */
  readonly deferred: number
}

/**
 * Syncs each calendar in turn, never two at once, each at its own `now`. Each
 * run's lease ends at the round's deadline: its reader's request start plus
 * that route's `maxDuration`, less `SYNC_DEADLINE_MARGIN_MS` (the hold), so a
 * killed function frees its calendar then (#407, #411). A calendar with under
 * `MIN_LEASE_SHARE` of the hold left is not started: it and the rest are
 * `deferred`. A thrown
 * run (its claim or release failed) counts as failed and the round goes on.
 * Logs carry the internal user id, the error's class name and a Google
 * refusal's status and reason, never the calendar id (the primary calendar's is the person's address). The
 * targets are one person's, and share that person's one calendarList reader.
 * A round that synced a calendar and started every one of them then plans the
 * person's duplicate collapse (`collapseDuplicates`, log mode: no write).
 */
async function syncEach(
  targets: readonly Target[],
  readCalendarList: CalendarListReader,
  clock: Clock,
  { startedMs, maxDurationS }: SyncLifetime,
): Promise<Round> {
  let synced = 0
  let failed = 0
  let skipped = 0
  let lostLease = 0
  const holdMs = maxDurationS * MS_PER_SECOND - SYNC_DEADLINE_MARGIN_MS
  const deadlineMs = startedMs + holdMs
  const minLeaseMs = holdMs * MIN_LEASE_SHARE
  for (const [index, { userId, calendarId }] of targets.entries()) {
    const now = clock()
    // A clock that steps back never stretches a lease past the hold.
    const leaseMs = Math.min(holdMs, deadlineMs - now.getTime())
    if (leaseMs < minLeaseMs) {
      return { tally: { synced, failed, skipped, lostLease }, deferred: targets.length - index }
    }
    try {
      const outcome = await syncGoogleCalendar(userId, calendarId, now, readCalendarList, leaseMs)
      if (outcome.kind === 'synced') synced += 1
      else if (outcome.kind === 'failed') failed += 1
      else if (outcome.kind === 'lost-lease') lostLease += 1
      else skipped += 1
    } catch (err) {
      failed += 1
      logger.error(
        { userId, errorName: errorName(unwrapQueryError(err)), ...importErrorFields(err) },
        'Google calendar sync threw',
      )
    }
  }
  // After the round's iCalUID fills: plan the person's stored duplicates (#377,
  // log mode, one bounded read, never throws). A round that deferred a calendar
  // leaves it to a later one; a round that started every calendar runs it even
  // when the last one ran long.
  if (synced > 0) await collapseDuplicates(targets[0]!.userId)
  return { tally: { synced, failed, skipped, lostLease }, deferred: 0 }
}

/**
 * When a calendar's newest attempt was (no migration, #407 review): its last
 * sync or recorded failure, or the lease a run claimed. A run's release clears
 * its lease, so one left behind is a run killed before it finished, and it
 * counts toward staleness and the order as an attempt that ended at the lease's
 * end. `greatest` skips nulls, so a calendar never attempted reads null.
 */
const lastAttempt = sql`greatest(${googleImportCalendars.lastSyncedAt}, ${googleImportCalendars.lastErrorAt}, ${googleImportCalendars.syncLockedUntil})`

/**
 * `userId`'s own selected calendars, as a round takes them. While Outlook is off, its
 * calendars stay picked but cannot be read: a round leaves them out, so they
 * use none of its places and none of their attempts counts as the newest.
 */
const selectedBy = (userId: string) =>
  and(
    eq(googleImportCalendars.userId, userId),
    eq(googleImportCalendars.selected, true),
    outlookCredentials() === null
      ? calendarOf('google', googleImportCalendars.calendarId)
      : undefined,
  )

/**
 * `userId`'s own selected calendars, least recently attempted first (never
 * attempted before all; the primary breaks a tie), at most
 * `MAX_SYNC_NOW_CALENDARS`: a round cut short by its deadline starts the next
 * one where it stopped, so no calendar waits behind the same ones every time.
 */
function ownSelectedCalendars(userId: string): Promise<Target[]> {
  return db
    .select({ userId: googleImportCalendars.userId, calendarId: googleImportCalendars.calendarId })
    .from(googleImportCalendars)
    .where(selectedBy(userId))
    .orderBy(
      sql`${lastAttempt} asc nulls first`,
      desc(googleImportCalendars.isPrimary),
      asc(googleImportCalendars.calendarId),
    )
    .limit(MAX_SYNC_NOW_CALENDARS)
}

/** A round's tally with the calendars it left for later. */
function asSyncNowTally({ tally, deferred }: Round): SyncNowTally {
  return { ...tally, deferred }
}

/**
 * "Sync now": `userId`'s own selected calendars, least recently attempted
 * first, at most `MAX_SYNC_NOW_CALENDARS`, leased until `lifetime`'s deadline
 * (the Settings action's request: the person waits on it).
 */
export async function syncUserCalendars(
  userId: string,
  lifetime: SyncLifetime,
  clock: Clock = wallClock,
): Promise<SyncNowTally> {
  const targets = await ownSelectedCalendars(userId)
  return asSyncNowTally(await syncEach(targets, calendarListOnce(userId), clock, lifetime))
}

/**
 * A pick's first sync (#414): the calendars `userId` just selected, in order,
 * as Sync now's round, so the on-read sync's hour need not pass first. It runs
 * after the response, leased until the picking request's deadline (`lifetime`); the sync skips a calendar no longer selected or not the
 * caller's. Logs counts only. Never throws: a run that throws counts as failed.
 */
export async function syncPickedCalendars(
  userId: string,
  calendarIds: readonly string[],
  lifetime: SyncLifetime,
  clock: Clock = wallClock,
): Promise<SyncNowTally> {
  const targets = calendarIds.map((calendarId) => ({ userId, calendarId }))
  const round = await syncEach(targets, calendarListOnce(userId), clock, lifetime)
  logger.info({ userId, ...round }, 'Synced picked Google calendars')
  return asSyncNowTally(round)
}

/** What `syncIfStale` did. It never throws: a failure is `error`. */
export type StaleSyncOutcome =
  | { readonly kind: 'none-selected' }
  | { readonly kind: 'fresh' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'ran'; readonly tally: GoogleSyncTally; readonly deferred: number }
  | { readonly kind: 'error' }

/**
 * The on-read sync (owner ruling): one cheap read of `userId`'s selected
 * calendars, then "Sync now"'s round only when the newest attempt (a success, a
 * recorded failure, or a killed run's leftover lease) is more than
 * `SYNC_INTERVAL_MINUTES` old or none was made, and no run holds a lease. Its
 * leases end at the reading request's deadline (`lifetime`: the round runs in
 * that request's `after()`, however late), and the calendars it cannot start
 * with `MIN_LEASE_SHARE` of the hold left wait for a later read. A run that
 * outlived its lease recorded a failure, and a killed one left its lease, so
 * the next read waits out the hour rather than repeating it at once. Two
 * concurrent calls that both pass the read still import each calendar once:
 * the lease makes the loser's claim a skip. Never throws, so it cannot fail a read.
 * No rate limiter need stand in front of a read, so a round notes the activity
 * itself before it writes (src/lib/reminder-activity.ts).
 */
export async function syncIfStale(
  userId: string,
  lifetime: SyncLifetime,
  clock: Clock = wallClock,
): Promise<StaleSyncOutcome> {
  try {
    const started = clock().getTime()
    const [state] = await db
      .select({
        selected: count(),
        newest: sql<Date | null>`max(${lastAttempt})`.mapWith(googleImportCalendars.lastSyncedAt),
        busy: sql<boolean>`coalesce(bool_or(${googleImportCalendars.syncLockedUntil} > now()), false)`,
      })
      .from(googleImportCalendars)
      .where(selectedBy(userId))
    if (state === undefined || state.selected === 0) return { kind: 'none-selected' }
    if (state.busy) return { kind: 'busy' }
    if (state.newest !== null && started - state.newest.getTime() <= STALE_AFTER_MS) {
      return { kind: 'fresh' }
    }
    await noteReminderActivity()
    const { tally, deferred } = await syncEach(
      await ownSelectedCalendars(userId),
      calendarListOnce(userId),
      clock,
      lifetime,
    )
    logger.info({ userId, tally, deferred }, 'Synced stale Google calendars')
    return { kind: 'ran', tally, deferred }
  } catch (err) {
    logger.error(
      { userId, errorName: errorName(unwrapQueryError(err)), ...importErrorFields(err) },
      'Stale Google sync failed',
    )
    return { kind: 'error' }
  }
}
