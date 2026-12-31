import { and, eq } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import type { z } from 'zod'
import { db } from '@/db'
import { measureEntries, measures } from '@/db/schema'
import { localDateKey } from '@/lib/check-in-prompt'
import { occurredAt } from '@/lib/entry-instant'
import { logger } from '@/lib/logger'
import { NOTHING_SAVED } from '@/lib/refusals'
import {
  ENTRY_SAVE_FAILED,
  canonicalEntryValue,
  entryDateError,
  type logMeasureEntrySchema,
} from '@/lib/schemas/goals'
import type { MeasureDimension } from '@/lib/units'

// Logging a value for a measure, for the goal page's action and the app's API.
// `userId` is the caller's, from the session or the token: the measure is read
// back by id AND user before an entry is written, and the composite
// (measure_id, user_id) FK refuses it in SQL as well.

const SAVE_FAILED = { error: ENTRY_SAVE_FAILED } as const
const NOT_WRITTEN = { error: NOTHING_SAVED } as const
export const MEASURE_NOT_FOUND = 'Measure not found'

interface EntryLogged {
  readonly data: { readonly id: string }
}
interface EntryRefused {
  readonly error: unknown
}

interface LogOptions {
  /** The zone that says what today is. */
  readonly timeZone: string
  /** The id to save it under, once; one that is taken fails. */
  readonly id?: string
}

/** Logs a parsed entry on a day in the backfill window. "Today" is the server's clock in `timeZone`. */
export async function logMeasureEntryFor(
  userId: string,
  { measureId, value, unit, date, note, source }: z.infer<typeof logMeasureEntrySchema>,
  { timeZone, id }: LogOptions,
): Promise<EntryLogged | EntryRefused> {
  const now = new Date()
  const today = localDateKey(now, timeZone)
  const dateError = entryDateError(date, today)
  if (dateError !== null) return { error: dateError }

  let measure: { readonly dimension: MeasureDimension } | undefined
  try {
    ;[measure] = await db
      .select({ dimension: measures.dimension })
      .from(measures)
      .where(and(eq(measures.id, measureId), eq(measures.userId, userId)))
      .limit(1)
  } catch (error) {
    logger.error({ error }, 'logMeasureEntry measure read failed')
    return NOT_WRITTEN
  }
  if (!measure) return { error: MEASURE_NOT_FOUND }
  const canonical = canonicalEntryValue(measure.dimension, value, unit)
  if ('error' in canonical) return { error: canonical.error }

  let savedId: string
  try {
    const insert = db.insert(measureEntries).values({
      userId: userId,
      measureId,
      value: canonical.value,
      localDate: date,
      occurredAt: occurredAt(date, today, timeZone, now),
      source,
      note: note ?? null,
      createdAt: now,
      updatedAt: now,
      ...(id !== undefined && { id }),
    })
    const kept =
      id === undefined ? insert : insert.onConflictDoNothing({ target: measureEntries.id })
    const [row] = await kept.returning({ id: measureEntries.id })
    // Only an id that was asked for can be taken: another entry has it.
    if (!row) return SAVE_FAILED
    savedId = row.id
  } catch (error) {
    logger.error({ error }, 'logMeasureEntry failed')
    return SAVE_FAILED
  }
  // The row is committed: a cache failure must not answer "failed" (Retry would duplicate it).
  try {
    revalidatePath('/goals', 'layout')
  } catch (error) {
    logger.error({ error }, 'logMeasureEntry revalidate failed')
  }
  return { data: { id: savedId } }
}
