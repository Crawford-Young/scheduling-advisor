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
  deleteMeasureSchema,
  entryDateError,
  logMeasureEntrySchema,
  updateMeasureEntrySchema,
} from '@/lib/schemas/goals'
import type { MeasureDimension } from '@/lib/units'
import { wallClockToUtc } from '@/lib/series-generation'
import { deleteUnusedMeasure } from '@/server/goal-writes'
import { getViewerTimeZone } from '@/server/viewer-zone'

// THREAT MODEL: every export here is a client-callable POST endpoint (the goal
// page now, Cy's confirmed proposal in slice 4). Identity comes ONLY from
// auth() inside each function; inputs are strict Zod, so a `userId` key is
// refused. The measure is read back by id AND user before an entry is written
// (the composite (measure_id, user_id) FK refuses it in SQL as well), and an
// entry is read, updated and deleted by id AND user. "Today" is the server's clock in the `tz`
// zone: the client names the day, never what today is. A measure is deleted by id AND user, and only
// while no entry, goal target or habit link refers to it (`deleteUnusedMeasure`).

interface Failure {
  readonly error: unknown
}
interface EntrySaved {
  readonly data: { readonly id: string }
}
interface SignedIn {
  readonly userId: string
}
type EntryResult = EntrySaved | Failure

const UNAUTHORIZED = { error: 'Unauthorized' } as const
const RATE_LIMITED = { error: 'Too many requests' } as const
const SAVE_FAILED = { error: 'Failed to save entry' } as const
const DELETE_FAILED = { error: 'Failed to delete entry' } as const
const DELETE_MEASURE_FAILED = { error: 'Failed to delete measure' } as const
const NOON_HOUR = 12

async function signedInUser(): Promise<SignedIn | Failure> {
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
  let caller: SignedIn | Failure
  try {
    caller = await signedInUser()
  } catch (error) {
    logger.error({ error }, 'logMeasureEntry sign-in check failed')
    return SAVE_FAILED
  }
  if ('error' in caller) return caller
  const parsed = logMeasureEntrySchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { measureId, value, unit, date, note, source } = parsed.data
  let zone: string
  try {
    zone = await getViewerTimeZone()
  } catch (error) {
    logger.error({ error }, 'logMeasureEntry viewer zone failed')
    return SAVE_FAILED
  }
  const now = new Date()
  const today = localDateKey(now, zone)
  const dateError = entryDateError(date, today)
  if (dateError !== null) return { error: dateError }

  let measure: { readonly dimension: MeasureDimension } | undefined
  try {
    ;[measure] = await db
      .select({ dimension: measures.dimension })
      .from(measures)
      .where(and(eq(measures.id, measureId), eq(measures.userId, caller.userId)))
      .limit(1)
  } catch (error) {
    logger.error({ error }, 'logMeasureEntry measure read failed')
    return SAVE_FAILED
  }
  if (!measure) return { error: 'Measure not found' }
  const canonical = canonicalEntryValue(measure.dimension, value, unit)
  if ('error' in canonical) return { error: canonical.error }

  let savedId: string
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
    savedId = (row as { id: string }).id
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

/**
 * Edits one of the caller's entries: value (in `unit`), day and note. A moved
 * entry's new day must be in the backfill window; one kept on its day is saved
 * there however old (#228).
 */
export async function updateMeasureEntry(input: unknown): Promise<EntryResult> {
  let caller: SignedIn | Failure
  try {
    caller = await signedInUser()
  } catch (error) {
    logger.error({ error }, 'updateMeasureEntry sign-in check failed')
    return SAVE_FAILED
  }
  if ('error' in caller) return caller
  const parsed = updateMeasureEntrySchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { id, measureId, value, unit, date, note } = parsed.data
  let zone: string
  try {
    zone = await getViewerTimeZone()
  } catch (error) {
    logger.error({ error }, 'updateMeasureEntry viewer zone failed')
    return SAVE_FAILED
  }
  const now = new Date()
  const today = localDateKey(now, zone)

  const owned = and(eq(measureEntries.id, id), eq(measureEntries.userId, caller.userId))
  // The composite (measure_id, user_id) FK makes the measure the caller's too.
  let entry: { measureId: string; localDate: string; dimension: MeasureDimension } | undefined
  try {
    ;[entry] = await db
      .select({
        measureId: measureEntries.measureId,
        localDate: measureEntries.localDate,
        dimension: measures.dimension,
      })
      .from(measureEntries)
      .innerJoin(measures, eq(measures.id, measureEntries.measureId))
      .where(owned)
      .limit(1)
  } catch (error) {
    logger.error({ error }, 'updateMeasureEntry entry read failed')
    return SAVE_FAILED
  }
  if (!entry || (measureId !== undefined && measureId !== entry.measureId)) {
    return { error: 'Entry not found' }
  }
  // The window bounds a day the caller picks: an entry kept on its own day stays editable (#228).
  const dateError = date === entry.localDate ? null : entryDateError(date, today)
  if (dateError !== null) return { error: dateError }
  const canonical = canonicalEntryValue(entry.dimension, value, unit)
  if ('error' in canonical) return { error: canonical.error }

  // A moved entry is restamped; one kept on its day keeps its order within it.
  const moved = date === entry.localDate ? {} : { occurredAt: occurredAt(date, today, zone, now) }
  try {
    const rows = await db
      .update(measureEntries)
      .set({
        value: canonical.value,
        localDate: date,
        ...moved,
        note: note ?? null,
        updatedAt: now,
      })
      .where(owned)
      .returning({ id: measureEntries.id })
    if (rows.length === 0) return { error: 'Entry not found' }
  } catch (error) {
    logger.error({ error }, 'updateMeasureEntry failed')
    return { error: 'Failed to save entry' }
  }
  // The write is committed: a cache failure must not answer as a thrown action.
  try {
    revalidatePath('/goals', 'layout')
  } catch (error) {
    logger.error({ error }, 'updateMeasureEntry revalidate failed')
  }
  return { data: { id } }
}

/** Deletes one of the caller's entries. */
export async function deleteMeasureEntry(input: unknown): Promise<EntryResult> {
  let caller: SignedIn | Failure
  try {
    caller = await signedInUser()
  } catch (error) {
    logger.error({ error }, 'deleteMeasureEntry sign-in check failed')
    return DELETE_FAILED
  }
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
  // The row is gone: a cache failure must not answer as a thrown action.
  try {
    revalidatePath('/goals', 'layout')
  } catch (error) {
    logger.error({ error }, 'deleteMeasureEntry revalidate failed')
  }
  return { data: { id } }
}

/**
 * Deletes a measure nothing refers to, which frees its place under
 * MAX_MEASURES. One with an entry, or that a goal uses, is refused: no entry
 * is ever deleted with its measure.
 */
export async function deleteMeasure(input: unknown): Promise<EntryResult> {
  let caller: SignedIn | Failure
  try {
    caller = await signedInUser()
  } catch (error) {
    logger.error({ error }, 'deleteMeasure sign-in check failed')
    return DELETE_MEASURE_FAILED
  }
  if ('error' in caller) return caller
  const parsed = deleteMeasureSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { id } = parsed.data

  try {
    const outcome = await deleteUnusedMeasure(db, { userId: caller.userId, measureId: id })
    if (outcome === 'not-found') return { error: 'Measure not found' }
    if (outcome === 'in-use') {
      return { error: 'This measure has entries or a goal uses it, so it cannot be deleted.' }
    }
  } catch (error) {
    logger.error({ error }, 'deleteMeasure failed')
    return DELETE_MEASURE_FAILED
  }
  // The row is gone: a cache failure must not answer as a thrown action.
  try {
    revalidatePath('/goals', 'layout')
  } catch (error) {
    logger.error({ error }, 'deleteMeasure revalidate failed')
  }
  return { data: { id } }
}
