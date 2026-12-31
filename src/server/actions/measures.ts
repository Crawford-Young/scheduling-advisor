'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { measureEntries, measures } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { NOTHING_SAVED } from '@/lib/refusals'
import { localDateKey } from '@/lib/check-in-prompt'
import {
  ENTRY_DELETE_FAILED,
  ENTRY_GONE,
  ENTRY_SAVE_FAILED,
  canonicalEntryValue,
  deleteMeasureEntrySchema,
  deleteMeasureSchema,
  entryDateError,
  logMeasureEntrySchema,
  measureEntryChangesSchema,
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
const SAVE_FAILED = { error: ENTRY_SAVE_FAILED } as const
const DELETE_FAILED = { error: ENTRY_DELETE_FAILED } as const
/** A failure before any write, so never one the page has to doubt. */
const NOT_WRITTEN = { error: NOTHING_SAVED } as const
const NOT_THERE = { error: ENTRY_GONE } as const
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
    return NOT_WRITTEN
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
    return NOT_WRITTEN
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
    return NOT_WRITTEN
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
 * Saves what the caller changed in one of their entries: value (in its unit),
 * day and note, each kept as stored when not named. A moved entry's new day must
 * be in the backfill window; one kept on its day is saved there however old
 * (#228). A new meaning of the input takes a new exported name, so a page loaded
 * before it is told to reload.
 */
export async function saveMeasureEntryChanges(input: unknown): Promise<EntryResult> {
  let caller: SignedIn | Failure
  try {
    caller = await signedInUser()
  } catch (error) {
    logger.error({ error }, 'saveMeasureEntryChanges sign-in check failed')
    return NOT_WRITTEN
  }
  if ('error' in caller) return caller
  const parsed = measureEntryChangesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { id, value, date, note } = parsed.data
  let zone: string
  try {
    zone = await getViewerTimeZone()
  } catch (error) {
    logger.error({ error }, 'saveMeasureEntryChanges viewer zone failed')
    return NOT_WRITTEN
  }
  const now = new Date()
  const today = localDateKey(now, zone)

  const owned = and(eq(measureEntries.id, id), eq(measureEntries.userId, caller.userId))
  // The composite (measure_id, user_id) FK makes the measure the caller's too.
  let entry: { localDate: string; dimension: MeasureDimension } | undefined
  try {
    ;[entry] = await db
      .select({
        localDate: measureEntries.localDate,
        dimension: measures.dimension,
      })
      .from(measureEntries)
      .innerJoin(measures, eq(measures.id, measureEntries.measureId))
      .where(owned)
      .limit(1)
  } catch (error) {
    logger.error({ error }, 'saveMeasureEntryChanges entry read failed')
    return NOT_WRITTEN
  }
  if (!entry) return NOT_THERE
  // The window bounds a day the caller picks: an entry kept on its own day stays editable (#228).
  const dateError = date === undefined ? null : entryDateError(date, today)
  if (dateError !== null && date !== entry.localDate) return { error: dateError }
  const canonical =
    value === undefined ? {} : canonicalEntryValue(entry.dimension, value.amount, value.unit)
  if ('error' in canonical) return { error: canonical.error }
  if (value === undefined && date === undefined && note === undefined) return { data: { id } }

  // Judged by the row as it is written, since another save may land after the
  // read: an entry already on `date` keeps its order within that day, and a day
  // past the window is taken only by an entry still on it.
  const day =
    date === undefined
      ? {}
      : {
          localDate: date,
          occurredAt: sql`case when ${measureEntries.localDate} = ${date} then ${measureEntries.occurredAt} else ${occurredAt(date, today, zone, now).toISOString()}::timestamptz end`,
        }
  const stillThere =
    date === undefined || dateError === null ? undefined : eq(measureEntries.localDate, date)
  try {
    const rows = await db
      .update(measureEntries)
      .set({
        ...canonical,
        ...day,
        note,
        updatedAt: now,
      })
      .where(and(owned, stillThere))
      .returning({ id: measureEntries.id })
    if (rows.length === 0) return { error: dateError ?? ENTRY_GONE }
  } catch (error) {
    logger.error({ error }, 'saveMeasureEntryChanges failed')
    return SAVE_FAILED
  }
  // The write is committed: a cache failure must not answer as a thrown action.
  try {
    revalidatePath('/goals', 'layout')
  } catch (error) {
    logger.error({ error }, 'saveMeasureEntryChanges revalidate failed')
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
    return NOT_WRITTEN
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
    if (rows.length === 0) return NOT_THERE
  } catch (error) {
    logger.error({ error }, 'deleteMeasureEntry failed')
    return DELETE_FAILED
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
