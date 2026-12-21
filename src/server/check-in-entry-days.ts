// Keeping a check-in's goal values on the session's own day (#249). A PLAIN
// server module, never 'use server' and never client-reachable: it takes the
// caller's `userId`, so only a server action that derived it from auth() may
// call it (saveCheckIn, saveDayCheckIn). Every read and write binds the user.
//
// A value logged with a check-in is stamped with the session's start
// (`logCheckInMeasures`). When the event moves and the check-in is saved
// again, the check-in takes the new start, and this moves its values with it:
// a day the values could not be logged on (the future, or past the backfill
// window) keeps the old one.
import { revalidatePath } from 'next/cache'
import { and, eq, inArray, ne } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, measureEntries } from '@/db/schema'
import { localDateKey } from '@/lib/check-in-prompt'
import { logger } from '@/lib/logger'
import { entryDateError } from '@/lib/schemas/goals'

/**
 * Re-stamps the values of the caller's check-ins on `eventIds` whose time no
 * longer matches the check-in's. Never throws: the check-in is saved already,
 * so a failure is logged and the next save repairs it.
 */
export async function restampCheckInEntries(
  userId: string,
  eventIds: readonly string[],
  timeZone: string,
  now: Date = new Date(),
): Promise<void> {
  try {
    const moved = await db
      .selectDistinct({ id: checkIns.id, occurredAt: checkIns.occurredAt })
      .from(checkIns)
      .innerJoin(
        measureEntries,
        and(
          eq(measureEntries.checkInId, checkIns.id),
          eq(measureEntries.userId, userId),
          ne(measureEntries.occurredAt, checkIns.occurredAt),
        ),
      )
      .where(and(eq(checkIns.userId, userId), inArray(checkIns.eventId, [...eventIds])))
    const today = localDateKey(now, timeZone)
    const stamps = moved.flatMap(({ id, occurredAt }) => {
      const localDate = localDateKey(occurredAt, timeZone)
      return entryDateError(localDate, today) === null ? [{ id, occurredAt, localDate }] : []
    })
    if (stamps.length === 0) return
    await Promise.all(
      stamps.map(({ id, occurredAt, localDate }) =>
        db
          .update(measureEntries)
          .set({ localDate, occurredAt, updatedAt: now })
          .where(and(eq(measureEntries.checkInId, id), eq(measureEntries.userId, userId))),
      ),
    )
    revalidatePath('/goals', 'layout')
  } catch (error) {
    logger.error({ error }, 'restampCheckInEntries failed')
  }
}
