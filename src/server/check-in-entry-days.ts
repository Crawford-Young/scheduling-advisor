// Keeping a check-in's goal values on the session's own day (#249). A PLAIN
// server module, never 'use server' and never client-reachable: it takes the
// caller's `userId`, so only a caller that derived it from a verified identity
// may call it: the actions saveCheckInChanges and saveDayCheckInChanges,
// from auth(), and the phone app's save (src/server/core/app-check-in.ts), from
// the token row. Every read and write binds the user.
//
// A value logged with a check-in is stamped with the session's start
// (`logCheckInMeasures`). The action reads its check-ins' times before the
// save (`readCheckInTimes`); when the event moved, the save gives the check-in
// the new start, and `restampCheckInEntries` moves the values still on the old
// time with it. A value whose day the owner edited by hand (saveMeasureEntryChanges
// restamps it) no longer carries the old time, so it stays. A day the values
// could not be logged on (the future, or past the backfill window) keeps the
// old one.
import { revalidatePath } from 'next/cache'
import { and, eq, inArray } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, measureEntries } from '@/db/schema'
import { localDateKey } from '@/lib/check-in-prompt'
import { logger } from '@/lib/logger'
import { entryDateError } from '@/lib/schemas/goals'
import { getViewerTimeZone } from '@/server/viewer-zone'

/** A check-in and the time it carried when read. */
export interface CheckInTime {
  readonly id: string
  readonly occurredAt: Date
}

const timeColumns = { id: checkIns.id, occurredAt: checkIns.occurredAt }

/**
 * The caller's check-ins on `eventIds` and their times, read before a save.
 * Never throws: a failed read answers none, so nothing is re-stamped.
 */
export async function readCheckInTimes(
  userId: string,
  eventIds: readonly string[],
): Promise<readonly CheckInTime[]> {
  if (eventIds.length === 0) return []
  try {
    return await db
      .select(timeColumns)
      .from(checkIns)
      .where(and(eq(checkIns.userId, userId), inArray(checkIns.eventId, [...eventIds])))
  } catch (error) {
    logger.error({ error }, 'readCheckInTimes failed')
    return []
  }
}

/**
 * Moves the values of the caller's check-ins in `before` whose time changed in
 * the save to the new time and local day (the viewer's zone), but only values
 * still on the old time. Never throws: the check-in is saved already, so a
 * failure is logged and the values keep their day (the owner can move them).
 */
export async function restampCheckInEntries(
  userId: string,
  before: readonly CheckInTime[],
  now: Date = new Date(),
  readTimeZone: () => Promise<string> = getViewerTimeZone,
): Promise<void> {
  if (before.length === 0) return
  try {
    const was = new Map(before.map(({ id, occurredAt }) => [id, occurredAt]))
    const after = await db
      .select(timeColumns)
      .from(checkIns)
      .where(and(eq(checkIns.userId, userId), inArray(checkIns.id, [...was.keys()])))
    const moved = after.flatMap(({ id, occurredAt }) => {
      const from = was.get(id)
      return from === undefined || from.getTime() === occurredAt.getTime()
        ? []
        : [{ id, from, occurredAt }]
    })
    if (moved.length === 0) return
    const timeZone = await readTimeZone()
    const today = localDateKey(now, timeZone)
    const stamps = moved.flatMap((stamp) => {
      const localDate = localDateKey(stamp.occurredAt, timeZone)
      return entryDateError(localDate, today) === null ? [{ ...stamp, localDate }] : []
    })
    if (stamps.length === 0) return
    await Promise.all(
      stamps.map(({ id, from, occurredAt, localDate }) =>
        db
          .update(measureEntries)
          .set({ localDate, occurredAt, updatedAt: now })
          .where(
            and(
              eq(measureEntries.checkInId, id),
              eq(measureEntries.userId, userId),
              eq(measureEntries.occurredAt, from),
            ),
          ),
      ),
    )
    revalidatePath('/goals', 'layout')
  } catch (error) {
    logger.error({ error }, 'restampCheckInEntries failed')
  }
}
