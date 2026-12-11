'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, isNotNull, isNull, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, events, goalSeriesLinks, goals, measureEntries, measures } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { localDateKey } from '@/lib/check-in-prompt'
import {
  canonicalEntryValue,
  entryDateError,
  logCheckInMeasuresSchema,
  type CheckInMeasureEntryInput,
} from '@/lib/schemas/goals'
import type { MeasureDimension } from '@/lib/units'
import { getViewerTimeZone } from '@/server/viewer-zone'

// THREAT MODEL: every export here is a client-callable POST endpoint (the
// session page's and /reflections' check-in). Identity comes ONLY from auth()
// inside the function; the input is strict Zod, so a `userId`, a date or a
// source is refused. The check-in is read by event id AND user, joined to the
// event by id AND user; each measure must be a prompt measure of one of the
// caller's ACTIVE goals linked to that event's series (every join re-binds
// the user), and the upsert's conflict update binds the user as well. The
// entry's day is the session's start in the viewer's zone, never the client's.

interface Failure {
  readonly error: unknown
}
interface Logged {
  readonly data: { readonly saved: number }
}
type LogResult = Logged | Failure
interface SignedIn {
  readonly userId: string
}
interface MeasureValue {
  readonly measureId: string
  readonly value: number
}
interface CanonicalValues {
  readonly values: readonly MeasureValue[]
}

const UNAUTHORIZED = { error: 'Unauthorized' } as const
const RATE_LIMITED = { error: 'Too many requests' } as const
const NO_CHECK_IN = { error: 'Save the check-in first' } as const
const NOT_ASKED = { error: 'This check-in does not ask for that measure' } as const
const SAVE_FAILED = { error: 'Failed to save measures' } as const

async function signedInUser(): Promise<SignedIn | Failure> {
  const session = await auth()
  if (!session?.user?.id) return UNAUTHORIZED
  // Fails open: logging your own value costs no AI.
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return RATE_LIMITED
  return { userId: session.user.id }
}

/** The measures the caller's active goals linked to `seriesId` ask its check-ins for. */
async function askedMeasures(
  userId: string,
  seriesId: string | null,
): Promise<Map<string, MeasureDimension>> {
  if (seriesId === null) return new Map()
  const rows = await db
    .select({ id: measures.id, dimension: measures.dimension })
    .from(goalSeriesLinks)
    .innerJoin(
      goals,
      and(eq(goals.id, goalSeriesLinks.goalId), eq(goals.userId, userId), isNull(goals.archivedAt)),
    )
    .innerJoin(
      measures,
      and(eq(measures.id, goalSeriesLinks.promptMeasureId), eq(measures.userId, userId)),
    )
    .where(and(eq(goalSeriesLinks.userId, userId), eq(goalSeriesLinks.seriesId, seriesId)))
  return new Map(rows.map((row) => [row.id, row.dimension]))
}

/** Each entry's canonical value, or the first refusal. */
function canonicalValues(
  entries: readonly CheckInMeasureEntryInput[],
  asked: ReadonlyMap<string, MeasureDimension>,
): CanonicalValues | Failure {
  const values: MeasureValue[] = []
  for (const { measureId, value, unit } of entries) {
    const dimension = asked.get(measureId)
    if (dimension === undefined) return NOT_ASKED
    const canonical = canonicalEntryValue(dimension, value, unit)
    if ('error' in canonical) return { error: canonical.error }
    values.push({ measureId, value: canonical.value })
  }
  return { values }
}

/**
 * Logs the values a session's check-in asks for, one per prompt measure, on
 * the session's own day. It is a separate write after the check-in save, so a
 * retry resends only these; a re-save upserts on (check-in, measure).
 */
export async function logCheckInMeasures(input: unknown): Promise<LogResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = logCheckInMeasuresSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { userId } = caller
  const { eventId, entries } = parsed.data

  const [checkIn] = await db
    .select({ id: checkIns.id, occurredAt: checkIns.occurredAt, seriesId: events.seriesId })
    .from(checkIns)
    .innerJoin(events, and(eq(events.id, checkIns.eventId), eq(events.userId, userId)))
    .where(and(eq(checkIns.eventId, eventId), eq(checkIns.userId, userId)))
    .limit(1)
  if (!checkIn) return NO_CHECK_IN

  const now = new Date()
  const zone = await getViewerTimeZone()
  // The check-in copies the event's start, so this is the session's own day.
  const localDate = localDateKey(checkIn.occurredAt, zone)
  const dateError = entryDateError(localDate, localDateKey(now, zone))
  if (dateError !== null) return { error: dateError }

  const canonical = canonicalValues(entries, await askedMeasures(userId, checkIn.seriesId))
  if ('error' in canonical) return canonical

  const stamp = {
    userId,
    localDate,
    occurredAt: checkIn.occurredAt,
    source: 'check_in' as const,
    checkInId: checkIn.id,
    createdAt: now,
    updatedAt: now,
  }
  try {
    const rows = await db
      .insert(measureEntries)
      .values(canonical.values.map((entry) => ({ ...stamp, ...entry })))
      .onConflictDoUpdate({
        target: [measureEntries.checkInId, measureEntries.measureId],
        // The unique index is partial (manual entries have no check-in).
        targetWhere: isNotNull(measureEntries.checkInId),
        set: {
          value: sql`excluded.value`,
          localDate,
          occurredAt: checkIn.occurredAt,
          updatedAt: now,
        },
        // Belt and braces: the reads above already proved ownership.
        setWhere: eq(measureEntries.userId, userId),
      })
      .returning({ id: measureEntries.id })
    if (rows.length !== entries.length) return SAVE_FAILED
  } catch (error) {
    logger.error({ error }, 'logCheckInMeasures failed')
    return SAVE_FAILED
  }
  revalidatePath('/goals', 'layout')
  return { data: { saved: entries.length } }
}
