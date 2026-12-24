'use server'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, inArray, isNotNull } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { eventSeries, goalSeriesLinks, goals, measures } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { MAX_LINKS_PER_GOAL, linkSeriesSchema, unlinkSeriesSchema } from '@/lib/schemas/goals'
import { mergeRoots } from '@/lib/series-merge'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; inputs are strict Zod, so a
// `userId` key is refused. The goal, the series and the prompt measure are each
// read back as the caller's own before the write (the series FK alone is not
// user-scoped), and the upsert and delete bind the session user as well.

interface Failure {
  readonly error: unknown
}
interface LinkKey {
  readonly goalId: string
  readonly seriesId: string
}
interface PromptLink extends LinkKey {
  readonly promptMeasureId: string | null
}
interface Linked {
  readonly data: PromptLink
}
interface Unlinked {
  readonly data: LinkKey
}
interface SignedIn {
  readonly userId: string
}
type LinkResult = Linked | Failure
type UnlinkResult = Unlinked | Failure

const UNAUTHORIZED = { error: 'Unauthorized' } as const
const RATE_LIMITED = { error: 'Too many requests' } as const
const GOAL_NOT_FOUND = { error: 'Goal not found' } as const
const GOAL_ARCHIVED = { error: 'Restore this goal to link habits' } as const
const SERIES_NOT_FOUND = { error: 'Habit not found' } as const
const MEASURE_NOT_FOUND = { error: 'Measure not found' } as const
const LINK_NOT_FOUND = { error: 'Link not found' } as const
const LINK_CAP = { error: `A goal can have ${MAX_LINKS_PER_GOAL} linked habits` } as const

async function signedInUser(): Promise<SignedIn | Failure> {
  const session = await auth()
  if (!session?.user?.id) return UNAUTHORIZED
  // Fails open: editing your own goals costs no AI.
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return RATE_LIMITED
  return { userId: session.user.id }
}

function revalidateLinks(): void {
  revalidatePath('/goals', 'layout')
  revalidatePath('/events')
}

/** Null when the goal (active), series and measure are the caller's and the cap holds. */
async function linkError(
  userId: string,
  { goalId, seriesId, promptMeasureId }: z.infer<typeof linkSeriesSchema>,
): Promise<Failure | null> {
  const [[goal], [series], measure, linked] = await Promise.all([
    db
      .select({ archivedAt: goals.archivedAt })
      .from(goals)
      .where(and(eq(goals.id, goalId), eq(goals.userId, userId)))
      .limit(1),
    db
      .select({ id: eventSeries.id })
      .from(eventSeries)
      .where(and(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId)))
      .limit(1),
    promptMeasureId === undefined
      ? Promise.resolve([{ id: null }])
      : db
          .select({ id: measures.id })
          .from(measures)
          .where(and(eq(measures.id, promptMeasureId), eq(measures.userId, userId)))
          .limit(1),
    db
      .select({ seriesId: goalSeriesLinks.seriesId })
      .from(goalSeriesLinks)
      .where(and(eq(goalSeriesLinks.goalId, goalId), eq(goalSeriesLinks.userId, userId))),
  ])
  if (!goal) return GOAL_NOT_FOUND
  if (goal.archivedAt !== null) return GOAL_ARCHIVED
  if (!series) return SERIES_NOT_FOUND
  if (measure.length === 0) return MEASURE_NOT_FOUND
  const isNew = !linked.some((link) => link.seriesId === seriesId)
  if (isNew && linked.length >= MAX_LINKS_PER_GOAL) return LINK_CAP
  return null
}

/** Links one of the caller's series to one of their active goals, or updates its prompt measure. */
export async function linkSeries(input: unknown): Promise<LinkResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = linkSeriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { userId } = caller
  const refused = await linkError(userId, parsed.data)
  if (refused) return refused

  const { goalId, seriesId } = parsed.data
  const promptMeasureId = parsed.data.promptMeasureId ?? null
  try {
    const rows = await db
      .insert(goalSeriesLinks)
      .values({ goalId, userId, seriesId, promptMeasureId })
      .onConflictDoUpdate({
        target: [goalSeriesLinks.goalId, goalSeriesLinks.seriesId],
        set: { promptMeasureId },
        // Belt and braces: the reads above already proved ownership.
        setWhere: eq(goalSeriesLinks.userId, userId),
      })
      .returning({ goalId: goalSeriesLinks.goalId })
    if (rows.length === 0) return GOAL_NOT_FOUND
  } catch (error) {
    logger.error({ error }, 'linkSeries failed')
    return { error: 'Failed to link habit' }
  }
  revalidateLinks()
  return { data: { goalId, seriesId, promptMeasureId } }
}

/**
 * `seriesId` and every series of the caller's merged into it at any depth: a
 * merge copies the goal links onto the merged series and leaves its sources'
 * own, so unlinking the merged series unlinks them all.
 */
async function mergedFamily(userId: string, seriesId: string): Promise<string[]> {
  const mergedAway = await db
    .select({ id: eventSeries.id, mergedIntoId: eventSeries.mergedIntoId })
    .from(eventSeries)
    .where(and(eq(eventSeries.userId, userId), isNotNull(eventSeries.mergedIntoId)))
  // `seriesId` ends every walk, even when it was itself merged away.
  const sources = mergedAway.filter((row) => row.id !== seriesId)
  const roots = mergeRoots([...sources, { id: seriesId }])
  return [seriesId, ...sources.filter((row) => roots.get(row.id) === seriesId).map((row) => row.id)]
}

/**
 * Removes the link between one of the caller's goals and a series, and the
 * series merged into it; neither the goal nor any series is touched.
 */
export async function unlinkSeries(input: unknown): Promise<UnlinkResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = unlinkSeriesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { goalId, seriesId } = parsed.data

  try {
    const family = await mergedFamily(caller.userId, seriesId)
    const rows = await db
      .delete(goalSeriesLinks)
      .where(
        and(
          eq(goalSeriesLinks.goalId, goalId),
          inArray(goalSeriesLinks.seriesId, family),
          eq(goalSeriesLinks.userId, caller.userId),
        ),
      )
      .returning({ goalId: goalSeriesLinks.goalId })
    if (rows.length === 0) return LINK_NOT_FOUND
  } catch (error) {
    logger.error({ error }, 'unlinkSeries failed')
    return { error: 'Failed to unlink habit' }
  }
  revalidateLinks()
  return { data: { goalId, seriesId } }
}
