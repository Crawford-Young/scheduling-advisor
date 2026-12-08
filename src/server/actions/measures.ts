'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { measureEntries, measures } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { localDateKey } from '@/lib/check-in-prompt'
import {
  canonicalEntryValue,
  deleteMeasureEntrySchema,
  entryDateError,
  logMeasureEntrySchema,
} from '@/lib/schemas/goals'
import { wallClockToUtc } from '@/lib/series-generation'
import { getViewerTimeZone } from '@/server/viewer-zone'

// THREAT MODEL: every export here is a client-callable POST endpoint (the goal
// page now, Cy's confirmed proposal in slice 4). Identity comes ONLY from
// auth() inside each function; inputs are strict Zod, so a `userId` key is
// refused. The measure is read back by id AND user before an entry is written
// (the composite (measure_id, user_id) FK refuses it in SQL as well), and an
// entry is deleted by id AND user. "Today" is the server's clock in the `tz`
// zone: the client names the day, never what today is.

type Failure = { error: unknown }
type EntryResult = { data: { id: string } } | Failure

const UNAUTHORIZED = { error: 'Unauthorized' } as const
const RATE_LIMITED = { error: 'Too many requests' } as const
const NOON_HOUR = 12

async function signedInUser(): Promise<{ userId: string } | Failure> {
  const session = await auth()
  if (!session?.user?.id) return UNAUTHORIZED
  // Fails open: logging your own value costs no AI.
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return RATE_LIMITED
  return { userId: session.user.id }
}

/** Now for today; 12:00 in the viewer zone for a backfilled day (orders it within that day). */
function occurredAt(date: string, today: string, zone: string, now: Date): Date {
  if (date === today) return now
  const [year, month, day] = date.split('-').map(Number) as [number, number, number]
  return wallClockToUtc(zone, year, month - 1, day, NOON_HOUR, 0, 0, 0)
}

/** Logs a value for one of the caller's measures on a day in the backfill window. */
export async function logMeasureEntry(input: unknown): Promise<EntryResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = logMeasureEntrySchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { measureId, value, unit, date, note, source } = parsed.data
  const zone = await getViewerTimeZone()
  const now = new Date()
  const today = localDateKey(now, zone)
  const dateError = entryDateError(date, today)
  if (dateError !== null) return { error: dateError }

  const [measure] = await db
    .select({ dimension: measures.dimension })
    .from(measures)
    .where(and(eq(measures.id, measureId), eq(measures.userId, caller.userId)))
    .limit(1)
  if (!measure) return { error: 'Measure not found' }
  const canonical = canonicalEntryValue(measure.dimension, value, unit)
  if ('error' in canonical) return { error: canonical.error }

  try {
    const [row] = await db
      .insert(measureEntries)
      .values({
        userId: caller.userId,
        measureId,
        value: canonical.value,
        localDate: date,
        occurredAt: occurredAt(date, today, zone, now),
        source,
        note: note ?? null,
        createdAt: now,
        updatedAt: now,
      })
      .returning({ id: measureEntries.id })
    revalidatePath('/goals', 'layout')
    return { data: { id: (row as { id: string }).id } }
  } catch (error) {
    logger.error({ error }, 'logMeasureEntry failed')
    return { error: 'Failed to save entry' }
  }
}

/** Deletes one of the caller's entries. */
export async function deleteMeasureEntry(input: unknown): Promise<EntryResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = deleteMeasureEntrySchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { id } = parsed.data

  try {
    const rows = await db
      .delete(measureEntries)
      .where(and(eq(measureEntries.id, id), eq(measureEntries.userId, caller.userId)))
      .returning({ id: measureEntries.id })
    if (rows.length === 0) return { error: 'Entry not found' }
  } catch (error) {
    logger.error({ error }, 'deleteMeasureEntry failed')
    return { error: 'Failed to delete entry' }
  }
  revalidatePath('/goals', 'layout')
  return { data: { id } }
}
