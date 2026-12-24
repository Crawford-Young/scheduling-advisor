// Plain module, never 'use server': what a delete of events gives back (#1119),
// for the two that can take a fixed one, the event core's (`deleteEventFor`) and
// the calendar's multi-select (`deleteEvents`). It takes the caller's `userId`,
// so call it only with one derived from a verified identity.
import type { SQL } from 'drizzle-orm'
import { events } from '@/db/schema'
import { logger } from '@/lib/logger'
import { refillHeldDays, type DeletedRow } from '@/server/generation'
import { heldDaySeriesIds } from '@/server/google-import/released-starts'

type FreedColumns = Pick<typeof events, 'id' | 'seriesId' | 'startAt' | 'endAt' | 'allDay'> & {
  readonly held: SQL<string[] | null>
}

/** What a DELETE says of each row, for `refillFreedDays`. */
export function freedColumns(): FreedColumns {
  return {
    id: events.id,
    seriesId: events.seriesId,
    startAt: events.startAt,
    endAt: events.endAt,
    allDay: events.allDay,
    held: heldDaySeriesIds(),
  }
}

/**
 * Gives back the days the rows of one DELETE held, `deleted` being all it
 * answered (`freedColumns`). The delete has happened: a refill that fails is
 * logged, and the days stay empty.
 */
export async function refillFreedDays(
  userId: string,
  deleted: readonly (DeletedRow & { readonly id: string })[],
): Promise<void> {
  const eventIds = deleted.filter((row) => row.held?.length).map((row) => row.id)
  if (eventIds.length === 0) return
  try {
    const refilled = await refillHeldDays(userId, deleted)
    logger.info({ userId, eventIds, refilled }, 'Days deleted events held refilled')
  } catch (error) {
    logger.error({ error, userId, eventIds }, 'Refilling the days deleted events held failed')
  }
}
