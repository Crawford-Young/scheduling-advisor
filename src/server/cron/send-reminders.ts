import 'server-only'
import { z } from 'zod'
import { unwrapQueryError } from '@/lib/db-errors'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { noteReminderActivity } from '@/lib/redis'
import { reminderPush, reminderTopic } from '@/lib/reminder-push'
import { reportError } from '@/lib/report-error'
import { withDeadline } from '@/lib/with-deadline'
import { getNotificationService } from '@/server/services'
import type { NotificationService } from '@/server/services/interfaces/notification'
import {
  claimDueReminders,
  nextReminderDue,
  releaseReminders,
  releaseStamped,
  reminderCutoff,
  reminderDevices,
  standingSends,
  type ClaimedReminder,
  type ReminderDevice,
} from './reminder-claims'
import { readGate, writeNextDue } from './reminder-gate'

// The reminder push sender (cybond-specs#5), run every minute from outside.
// Most runs stop at the Redis gate. One that goes on claims the due events
// first and sends second, so runs that overlap never claim one event twice.

const MS_PER_SECOND = 1000
export const SEND_TIMEOUT_MS = 10_000
export const SEND_CONCURRENCY = 20
/**
 * The database client sets no deadline of its own, so each statement gets one.
 * The claim's is longer: one given up on may still commit after the release.
 */
export const CLAIM_TIMEOUT_MS = 20_000
export const QUERY_TIMEOUT_MS = 5000
/**
 * No send starts later than this into a run, so a run is done sending about
 * when the next begins. The slowest run fits the route's `maxDuration` (80 s):
 * - before the first send: gate 5 + claim 20 + devices 5 + next due 5 + marker 5 = 40 s,
 *   inside the 50 s;
 * - in all: 50 + the last send 10 + the note 5 + release 5 + wait 2 + release 5 = 77 s.
 */
export const SEND_BUDGET_MS = 50_000
/** A send starts on what was read at most this long ago; past it, the run checks again. */
export const SNAPSHOT_MAX_AGE_MS = 5000
/** Between the two tries at a release. */
export const RELEASE_RETRY_WAIT_MS = 2000

const HTTP_TOO_MANY_REQUESTS = 429
const HTTP_SERVER_ERROR = 500
const GONE_STATUS_CODES: ReadonlySet<number> = new Set([404, 410])
const pushErrorSchema = z.object({ statusCode: z.number() })

export interface ReminderCounts {
  /** 1 when the run read Postgres, 0 when it stopped at the gate. */
  readonly queried: number
  readonly claimed: number
  /** Pushes, one per device, by how they ended. */
  readonly sent: number
  readonly gone: number
  readonly failed: number
  readonly refused: number
  /** Not sent: the event or the device had changed since the claim. */
  readonly skipped: number
  /** Events given back for a later run. */
  readonly released: number
}

/** Only `failed` may work a minute later: `refused` is a bad key or a bad request. */
type SendResult = 'sent' | 'gone' | 'failed' | 'refused' | 'skipped'

interface Send {
  readonly reminder: ClaimedReminder
  readonly device: ReminderDevice
}

type StillStands = (send: Send) => Promise<boolean>

function logFailure(error: unknown, message: string): void {
  // A failed query's text carries its values: name only.
  logger.error({ errorName: errorName(unwrapQueryError(error)) }, message)
}

/**
 * Whether a send still stands. Every worker shares one read, repeated only
 * when a send is about to start on one older than `SNAPSHOT_MAX_AGE_MS`; the
 * run's own reads, no older than `stamp`, are the first. Rejects when the read fails.
 */
function standingCheck(ids: readonly string[], stamp: Date): StillStands {
  let readAt = stamp.getTime()
  let standing: ReturnType<typeof standingSends> | undefined
  return async ({ reminder, device }) => {
    if (Date.now() - readAt > SNAPSHOT_MAX_AGE_MS) {
      readAt = Date.now()
      standing = withDeadline(
        standingSends(ids, stamp),
        QUERY_TIMEOUT_MS,
        'Reminder check timed out',
      ).catch((error: unknown) => {
        logFailure(error, 'Could not check the reminders again')
        throw new Error('Reminder check failed')
      })
    }
    if (standing === undefined) return true
    return (await standing).some(
      ({ id, endpoint }) => id === reminder.id && endpoint === device.endpoint,
    )
  }
}

function failureOf(error: unknown): SendResult {
  const parsed = pushErrorSchema.safeParse(error)
  // No status: the request never got an answer (network, timeout).
  if (!parsed.success) return 'failed'
  const { statusCode } = parsed.data
  // Gone, but its row could not be removed this time.
  if (GONE_STATUS_CODES.has(statusCode)) return 'gone'
  return statusCode === HTTP_TOO_MANY_REQUESTS || statusCode >= HTTP_SERVER_ERROR
    ? 'failed'
    : 'refused'
}

async function sendOne(
  service: NotificationService,
  send: Send,
  stillStands: StillStands,
  stopAt: number,
): Promise<SendResult> {
  const { reminder, device } = send
  const { endpoint, p256dh, auth, timeZone, use24h } = device
  // Before the check too, which can take a while itself.
  if (Date.now() >= stopAt) return 'failed'
  try {
    if (!(await stillStands(send))) return 'skipped'
    const now = new Date()
    const cutoff = reminderCutoff(reminder).getTime()
    const secondsLeft = Math.floor((cutoff - now.getTime()) / MS_PER_SECOND)
    if (secondsLeft < 1 || now.getTime() >= stopAt) return 'failed'
    // web-push's own timeout only counts socket silence, so the deadline is ours.
    return await withDeadline(
      service.sendPush(
        { endpoint, p256dh, auth },
        reminderPush({ ...reminder, timeZone, use24h }, now),
        {
          TTL: secondsLeft,
          urgency: 'high',
          topic: reminderTopic(reminder.id),
          timeout: SEND_TIMEOUT_MS,
        },
      ),
      SEND_TIMEOUT_MS,
      'Push service timed out',
    )
  } catch (error) {
    // Logged already, by sendPush (without the endpoint) or by the check.
    return failureOf(error)
  }
}

/** Every result, by event id. */
async function sendAll(
  service: NotificationService,
  sends: readonly Send[],
  stillStands: StillStands,
  stopAt: number,
): Promise<ReadonlyMap<string, readonly SendResult[]>> {
  const results = new Map<string, SendResult[]>()
  // One iterator shared by every worker: each takes the next send when free.
  const queue = sends.values()
  const worker = async (): Promise<void> => {
    for (const send of queue) {
      const result = await sendOne(service, send, stillStands, stopAt)
      const { id } = send.reminder
      results.set(id, [...(results.get(id) ?? []), result])
    }
  }
  await Promise.all(Array.from({ length: SEND_CONCURRENCY }, worker))
  return results
}

/**
 * No device got it, and a later run may still reach one: a send failed for a
 * while, or was skipped, as when its owner has changed devices since. It ends
 * by itself: only a claim leads here, and a claim asks again whether the event
 * is due, wanted and before the cutoff.
 */
function worthRetrying(results: readonly SendResult[]): boolean {
  return !results.includes('sent') && (results.includes('failed') || results.includes('skipped'))
}

/**
 * The activity note goes first: a marker written while the claim stood knows
 * nothing of the reminder given back, and the note makes the next run read.
 * A claim left standing is a reminder lost, so a failed release is tried once
 * more; each failure is logged, and the second rejects.
 */
async function release(giveBack: () => Promise<number>): Promise<number> {
  await noteReminderActivity()
  const attempt = (): Promise<number> =>
    withDeadline(giveBack(), QUERY_TIMEOUT_MS, 'Release timed out').catch((error: unknown) => {
      logFailure(error, 'Could not release the reminder claims')
      throw error
    })
  try {
    return await attempt()
  } catch {
    // Safe where the first try did commit: both touch only this run's stamp.
    await new Promise((resolve) => setTimeout(resolve, RELEASE_RETRY_WAIT_MS))
    return attempt()
  }
}

async function releaseIds(ids: readonly string[], stamp: Date): Promise<number> {
  return ids.length === 0 ? 0 : release(() => releaseReminders(ids, stamp))
}

/** Gives claims back, then throws `error`, the one to report. */
async function releaseAndThrow(error: unknown, giveBack: () => Promise<number>): Promise<never> {
  try {
    await giveBack()
  } catch {
    // Logged already.
  }
  throw error
}

function counted(results: readonly SendResult[], result: SendResult): number {
  return results.filter((one) => one === result).length
}

export async function sendReminders(): Promise<ReminderCounts> {
  // Before any read: also the marker's `computedAt` and the claim's stamp.
  const now = new Date()
  const gate = await readGate(now)
  if (gate === 'skip') {
    return {
      queried: 0,
      claimed: 0,
      sent: 0,
      gone: 0,
      failed: 0,
      refused: 0,
      skipped: 0,
      released: 0,
    }
  }

  // Before the claim: without it there is nothing to claim for.
  const service = await getNotificationService()
  // A claim that fails may have been committed all the same, its answer lost.
  const claimed = await withDeadline(
    claimDueReminders(now),
    CLAIM_TIMEOUT_MS,
    'Claim timed out',
  ).catch((error: unknown) => releaseAndThrow(error, () => release(() => releaseStamped(now))))
  const claimedIds = claimed.map((reminder) => reminder.id)
  let devices: readonly ReminderDevice[]
  try {
    devices = await withDeadline(
      reminderDevices(claimed.map((reminder) => reminder.userId)),
      QUERY_TIMEOUT_MS,
      'Device read timed out',
    )
    if (gate === 'query') {
      const nextDue = await withDeadline(
        nextReminderDue(now),
        QUERY_TIMEOUT_MS,
        'Next due read timed out',
      )
      await writeNextDue(nextDue, now)
    }
  } catch (error) {
    return releaseAndThrow(error, () => releaseIds(claimedIds, now))
  }

  const sends = claimed.flatMap((reminder) =>
    devices
      .filter((device) => device.userId === reminder.userId)
      .map((device) => ({ reminder, device })),
  )
  const resultsByEvent = await sendAll(
    service,
    sends,
    standingCheck(claimedIds, now),
    now.getTime() + SEND_BUDGET_MS,
  )
  const retry = [...resultsByEvent].filter(([, results]) => worthRetrying(results))
  const released = await releaseIds(
    retry.map(([id]) => id),
    now,
  )

  const results = [...resultsByEvent.values()].flat()
  const counts: ReminderCounts = {
    queried: 1,
    claimed: claimed.length,
    sent: counted(results, 'sent'),
    gone: counted(results, 'gone'),
    failed: counted(results, 'failed'),
    refused: counted(results, 'refused'),
    skipped: counted(results, 'skipped'),
    released,
  }
  if (counts.refused > 0) {
    reportError(new Error(`Push services refused ${counts.refused} reminder pushes`))
  }
  if (counts.claimed > 0) logger.info(counts, 'Sent session reminders')
  return counts
}
