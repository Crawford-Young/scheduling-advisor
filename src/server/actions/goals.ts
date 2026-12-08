'use server'
import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { goals, measures } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { localDateKey } from '@/lib/check-in-prompt'
import {
  MAX_ACTIVE_GOALS,
  MAX_MEASURES,
  archiveGoalSchema,
  createGoalSchema,
  goalIdSchema,
  targetStartError,
  updateGoalSchema,
  type CreateGoalInput,
  type TargetInput,
} from '@/lib/schemas/goals'
import { replaceGoal, writeNewGoal, type GoalTargetRow } from '@/server/goal-writes'
import { getViewerTimeZone } from '@/server/viewer-zone'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; inputs are strict Zod, so a
// `userId` key is refused. Every read and write binds the session user, and an
// existing measure a target names is read back as the caller's own before the
// write (the composite (measure_id, user_id) FK refuses it in SQL as well).
// "Today" (a new goal's startedOn) is the server's clock in the `tz` zone.

type Failure = { error: unknown }
type GoalResult = { data: { id: string } } | Failure
type ArchiveResult = { data: { id: string; archived: boolean } } | Failure

const UNAUTHORIZED = { error: 'Unauthorized' } as const
const RATE_LIMITED = { error: 'Too many requests' } as const
const NOT_FOUND = { error: 'Goal not found' } as const
const MEASURE_NOT_FOUND = { error: 'Measure not found' } as const
const SAVE_FAILED = { error: 'Failed to save goal' } as const
const NAME_TAKEN = { error: 'A measure with that name already exists' } as const
const ACTIVE_CAP = { error: `You can have ${MAX_ACTIVE_GOALS} active goals` } as const
const MEASURE_CAP = { error: `You can have ${MAX_MEASURES} measures` } as const
const UNIQUE_VIOLATION = '23505'
/** The `measures` unique index on (user_id, lower(name)). */
const MEASURE_NAME_INDEX = 'measures_user_name_idx'

async function signedInUser(): Promise<{ userId: string } | Failure> {
  const session = await auth()
  if (!session?.user?.id) return UNAUTHORIZED
  // Fails open: editing your own goals costs no AI.
  const limit = await checkRateLimit(session.user.id)
  if (limit === 'limited') return RATE_LIMITED
  return { userId: session.user.id }
}

function revalidateGoals(): void {
  revalidatePath('/goals', 'layout')
}

function ownGoal(userId: string, id: string): ReturnType<typeof and> {
  return and(eq(goals.id, id), eq(goals.userId, userId))
}

async function activeGoalsFull(userId: string): Promise<boolean> {
  const active = await db.$count(goals, and(eq(goals.userId, userId), isNull(goals.archivedAt)))
  return active >= MAX_ACTIVE_GOALS
}

/** Null when every measure the input names exists for the caller (and the cap holds). */
async function measureError(
  userId: string,
  input: Pick<CreateGoalInput, 'measures' | 'targets'>,
): Promise<Failure | null> {
  const fresh = new Set(input.measures.map((m) => m.id))
  const existing = [...new Set(input.targets.map((t) => t.measureId))].filter(
    (id) => !fresh.has(id),
  )
  if (existing.length > 0) {
    const owned = await db
      .select({ id: measures.id })
      .from(measures)
      .where(and(eq(measures.userId, userId), inArray(measures.id, existing)))
    if (owned.length !== existing.length) return MEASURE_NOT_FOUND
  }
  if (fresh.size > 0) {
    const count = await db.$count(measures, eq(measures.userId, userId))
    if (count + fresh.size > MAX_MEASURES) return MEASURE_CAP
  }
  return null
}

function toTargetRow(t: TargetInput): GoalTargetRow {
  return {
    measureId: t.measureId,
    label: t.label,
    kind: t.kind,
    window: t.window,
    aggregation: t.aggregation,
    comparator: t.comparator ?? null,
    value: t.value,
    valueHi: t.valueHi ?? null,
    baseline: t.baseline ?? null,
    startsOn: t.startsOn ?? null,
    dueOn: t.dueOn ?? null,
  }
}

function writeRows(
  input: CreateGoalInput,
): Pick<Parameters<typeof replaceGoal>[1], 'title' | 'measures' | 'targets'> {
  return {
    title: input.title,
    measures: input.measures.map((m) => ({
      id: m.id,
      name: m.name,
      dimension: m.dimension,
      freeUnit: m.freeUnit ?? null,
    })),
    targets: input.targets.map(toTargetRow),
  }
}

/**
 * Whether the write hit the measure-name unique index. drizzle may wrap the
 * driver error, so the SQLSTATE and constraint sit on it or its cause; any
 * other unique violation (a client-chosen measure id already in use) is not
 * a name clash.
 */
function isNameClash(error: unknown): boolean {
  const clash = (e: unknown): boolean => {
    const fields = e as { code?: unknown; constraint?: unknown } | null
    return fields?.code === UNIQUE_VIOLATION && fields.constraint === MEASURE_NAME_INDEX
  }
  return clash(error) || clash((error as { cause?: unknown } | null)?.cause)
}

async function viewerToday(): Promise<string> {
  return localDateKey(new Date(), await getViewerTimeZone())
}

function writeFailure(error: unknown, label: string): Failure {
  if (isNameClash(error)) return NAME_TAKEN
  logger.error({ error }, `${label} failed`)
  return SAVE_FAILED
}

/** Creates an ongoing goal with its new measures and targets in one atomic batch. */
export async function createGoal(input: unknown): Promise<GoalResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = createGoalSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const startedOn = await viewerToday()
  const tooOld = targetStartError(parsed.data.targets, startedOn)
  if (tooOld) return { error: tooOld }
  const { userId } = caller
  if (await activeGoalsFull(userId)) return ACTIVE_CAP
  const refused = await measureError(userId, parsed.data)
  if (refused) return refused

  const goalId = randomUUID()
  try {
    await writeNewGoal(db, {
      userId,
      goalId,
      startedOn,
      now: new Date(),
      ...writeRows(parsed.data),
    })
  } catch (error) {
    return writeFailure(error, 'createGoal')
  }
  revalidateGoals()
  return { data: { id: goalId } }
}

/** Renames a goal and replaces its whole target list in one atomic batch. */
export async function updateGoal(input: unknown): Promise<GoalResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = updateGoalSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const tooOld = targetStartError(parsed.data.targets, await viewerToday())
  if (tooOld) return { error: tooOld }
  const { userId } = caller
  const { id } = parsed.data
  const [owned] = await db.select({ id: goals.id }).from(goals).where(ownGoal(userId, id)).limit(1)
  if (!owned) return NOT_FOUND
  const refused = await measureError(userId, parsed.data)
  if (refused) return refused

  try {
    await replaceGoal(db, { userId, goalId: id, now: new Date(), ...writeRows(parsed.data) })
  } catch (error) {
    return writeFailure(error, 'updateGoal')
  }
  revalidateGoals()
  return { data: { id } }
}

/** Archives a goal (off every list), or restores it under the active cap. */
export async function archiveGoal(input: unknown): Promise<ArchiveResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = archiveGoalSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { userId } = caller
  const { id, archived } = parsed.data
  if (!archived && (await activeGoalsFull(userId))) return ACTIVE_CAP

  const now = new Date()
  try {
    const rows = await db
      .update(goals)
      .set({ archivedAt: archived ? now : null, updatedAt: now })
      .where(ownGoal(userId, id))
      .returning({ id: goals.id })
    if (rows.length === 0) return NOT_FOUND
  } catch (error) {
    logger.error({ error }, 'archiveGoal failed')
    return SAVE_FAILED
  }
  revalidateGoals()
  return { data: { id, archived } }
}

/** Deletes a goal and its targets; its measures and their entries stay. */
export async function deleteGoal(input: unknown): Promise<GoalResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = goalIdSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { id } = parsed.data

  try {
    const rows = await db
      .delete(goals)
      .where(ownGoal(caller.userId, id))
      .returning({ id: goals.id })
    if (rows.length === 0) return NOT_FOUND
  } catch (error) {
    logger.error({ error }, 'deleteGoal failed')
    return { error: 'Failed to delete goal' }
  }
  revalidateGoals()
  return { data: { id } }
}
