// Rounds of Google calendar syncs (cybond-specs#44): one person's "Sync now",
// a pick's first sync, and the on-read sync that runs when their newest sync is
// over an hour old. Every round is the one bounded loop, `syncEach`.
// Plain server-only, never 'use server' and never client-reachable: both take
// the caller's `userId` and read only that person's rows.
import { and, asc, count, desc, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { googleImportCalendars } from '@/db/schema'
import { SYNC_INTERVAL_MINUTES, type GoogleSyncTally, type SyncNowTally } from '@/lib/google-import'
import { googleErrorFields } from '@/lib/google-error'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { collapseDuplicates } from '@/server/google-import/collapse'
import {
  calendarListOnce,
  syncGoogleCalendar,
  type CalendarListReader,
} from '@/server/google-import/sync'

/** The most of one person's selected calendars a "Sync now" syncs. */
export const MAX_SYNC_NOW_CALENDARS = 20
/**
 * How long an on-read sync may keep starting calendars, from its start. It runs
 * in `after()`, which lives only as long as the route's `maxDuration`. Its
 * readers are the calendar page, Cy's `getWeekSchedule` and, since #412 wired
 * `syncAfterRead` into `src/app/api/mcp/route.ts`, the MCP schedule reads. 15
 * seconds stays under that route's 30, leaving the rest to the calendar in flight.
 */
export const SYNC_ON_READ_BUDGET_MS = 15_000
/**
 * When an on-read round's leases end, from its start: the MCP route's whole
 * `maxDuration` (30 s), the shortest of its readers'. A run cut off writes
 * nothing (its writes are one batch), and its calendar is free again by then,
 * never held for `SYNC_LEASE_MS` (#411).
 */
export const SYNC_ON_READ_HOLD_MS = 30_000
/**
 * How long "Sync now" and a pick's first sync may keep starting calendars, from
 * the round's start (#407, #414). The rest wait for the next press or read.
 */
export const SYNC_NOW_BUDGET_MS = 30_000
/**
 * When a "Sync now" or pick round's leases end, from its start: a calendar
 * started at the budget's edge still has 30 seconds, and one its function was
 * killed under is free a minute after the press, never `SYNC_LEASE_MS` later.
 */
export const SYNC_NOW_HOLD_MS = 60_000

const MS_PER_MINUTE = 60_000
/** A person's calendars are stale once their newest sync is more than this old. */
const STALE_AFTER_MS = SYNC_INTERVAL_MINUTES * MS_PER_MINUTE

interface Target {
  readonly userId: string
  readonly calendarId: string
}

type Clock = () => Date

const wallClock: Clock = () => new Date()

/** A round's time, both from its start: when it stops starting calendars, and when their leases end. */
interface RoundBudget {
  readonly startWithinMs: number
  readonly holdForMs: number
}

const SYNC_NOW_ROUND: RoundBudget = {
  startWithinMs: SYNC_NOW_BUDGET_MS,
  holdForMs: SYNC_NOW_HOLD_MS,
}
const ON_READ_ROUND: RoundBudget = {
  startWithinMs: SYNC_ON_READ_BUDGET_MS,
  holdForMs: SYNC_ON_READ_HOLD_MS,
}

interface Round {
  readonly tally: GoogleSyncTally
  /** Calendars not started because the budget ran out. */
  readonly deferred: number
}

/**
 * Syncs each calendar in turn, never two at once, each at its own `now`, and
 * starts none once `budget.startWithinMs` has passed since `startedMs` (by
 * default, the first calendar's `now`). Each run's lease ends when the round's
 * hold does (`budget.holdForMs` after the start), so a run its function cannot
 * finish, or a killed function, frees its calendar then (#407, #411). A thrown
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
  budget: RoundBudget,
  startedMs?: number,
): Promise<Round> {
  let synced = 0
  let failed = 0
  let skipped = 0
  let lostLease = 0
  let origin = startedMs
  for (const [index, { userId, calendarId }] of targets.entries()) {
    const now = clock()
    origin ??= now.getTime()
    const elapsed = now.getTime() - origin
    if (elapsed >= budget.startWithinMs) {
      return { tally: { synced, failed, skipped, lostLease }, deferred: targets.length - index }
    }
    try {
      const outcome = await syncGoogleCalendar(
        userId,
        calendarId,
        now,
        readCalendarList,
        budget.holdForMs - elapsed,
      )
      if (outcome.kind === 'synced') synced += 1
      else if (outcome.kind === 'failed') failed += 1
      else if (outcome.kind === 'lost-lease') lostLease += 1
      else skipped += 1
    } catch (err) {
      failed += 1
      logger.error(
        { userId, errorName: errorName(unwrapQueryError(err)), ...googleErrorFields(err) },
        'Google calendar sync threw',
      )
    }
  }
  // After the round's iCalUID fills: plan the person's stored duplicates (#377,
  // log mode, one bounded read, never throws). A round that deferred a calendar
  // for the budget leaves it to a later one; a round that started every
  // calendar runs it even when the last one ran past the budget.
  if (synced > 0) await collapseDuplicates(targets[0]!.userId)
  return { tally: { synced, failed, skipped, lostLease }, deferred: 0 }
}

/** `userId`'s own selected calendars, primary first, at most `MAX_SYNC_NOW_CALENDARS`. */
function ownSelectedCalendars(userId: string): Promise<Target[]> {
  return db
    .select({ userId: googleImportCalendars.userId, calendarId: googleImportCalendars.calendarId })
    .from(googleImportCalendars)
    .where(and(eq(googleImportCalendars.userId, userId), eq(googleImportCalendars.selected, true)))
    .orderBy(desc(googleImportCalendars.isPrimary), asc(googleImportCalendars.calendarId))
    .limit(MAX_SYNC_NOW_CALENDARS)
}

/** A round's tally with the calendars it left for later. */
function asSyncNowTally({ tally, deferred }: Round): SyncNowTally {
  return { ...tally, deferred }
}

/**
 * "Sync now": `userId`'s own selected calendars, primary first, at most
 * `MAX_SYNC_NOW_CALENDARS`, within `SYNC_NOW_BUDGET_MS` (the person waits on it).
 */
export async function syncUserCalendars(
  userId: string,
  clock: Clock = wallClock,
): Promise<SyncNowTally> {
  const targets = await ownSelectedCalendars(userId)
  return asSyncNowTally(await syncEach(targets, calendarListOnce(userId), clock, SYNC_NOW_ROUND))
}

/**
 * A pick's first sync (#414): the calendars `userId` just selected, in order,
 * as Sync now's round, so the on-read sync's hour need not pass first. It runs
 * after the response; the sync skips a calendar no longer selected or not the
 * caller's. Logs counts only. Never throws: a run that throws counts as failed.
 */
export async function syncPickedCalendars(
  userId: string,
  calendarIds: readonly string[],
  clock: Clock = wallClock,
): Promise<SyncNowTally> {
  const targets = calendarIds.map((calendarId) => ({ userId, calendarId }))
  const round = await syncEach(targets, calendarListOnce(userId), clock, SYNC_NOW_ROUND)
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
 * calendars, then "Sync now"'s round only when the newest finished run (a
 * success or a recorded failure) is more than `SYNC_INTERVAL_MINUTES` old or
 * none has run, and no run holds a lease. The round starts no calendar after
 * `SYNC_ON_READ_BUDGET_MS`, and its leases end by `SYNC_ON_READ_HOLD_MS`; the
 * rest wait for a later read. Two concurrent
 * calls that both pass the read still import each calendar once: the lease
 * makes the loser's claim a skip. Never throws, so it cannot fail a read.
 */
export async function syncIfStale(
  userId: string,
  clock: Clock = wallClock,
): Promise<StaleSyncOutcome> {
  try {
    const started = clock().getTime()
    const [state] = await db
      .select({
        selected: count(),
        newest:
          sql<Date | null>`max(greatest(${googleImportCalendars.lastSyncedAt}, ${googleImportCalendars.lastErrorAt}))`.mapWith(
            googleImportCalendars.lastSyncedAt,
          ),
        busy: sql<boolean>`coalesce(bool_or(${googleImportCalendars.syncLockedUntil} > now()), false)`,
      })
      .from(googleImportCalendars)
      .where(
        and(eq(googleImportCalendars.userId, userId), eq(googleImportCalendars.selected, true)),
      )
    if (state === undefined || state.selected === 0) return { kind: 'none-selected' }
    if (state.busy) return { kind: 'busy' }
    if (state.newest !== null && started - state.newest.getTime() <= STALE_AFTER_MS) {
      return { kind: 'fresh' }
    }
    const { tally, deferred } = await syncEach(
      await ownSelectedCalendars(userId),
      calendarListOnce(userId),
      clock,
      ON_READ_ROUND,
      started,
    )
    logger.info({ userId, tally, deferred }, 'Synced stale Google calendars')
    return { kind: 'ran', tally, deferred }
  } catch (err) {
    logger.error(
      { userId, errorName: errorName(unwrapQueryError(err)), ...googleErrorFields(err) },
      'Stale Google sync failed',
    )
    return { kind: 'error' }
  }
}
