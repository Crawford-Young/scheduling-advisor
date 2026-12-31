'use server'
import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, inArray, isNull, not, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, goalTargets, goals, measures } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { GOAL_NOT_FOUND } from '@/lib/goals/refusals'
import { mergeGoalEdit } from '@/lib/goals/goal-edit'
import { logger } from '@/lib/logger'
import { localDateKey } from '@/lib/check-in-prompt'
import {
  GOAL_SAVE_FAILED,
  MAX_ACTIVE_GOALS,
  MAX_MEASURES,
  archiveGoalSchema,
  checkpointsError,
  createGoalSchema,
  goalIdSchema,
  setGoalDoneEventSchema,
  setGoalShareLevelSchema,
  targetDateError,
  targetStartError,
  goalChangesSchema,
  type GoalChanges,
  type CreateGoalInput,
  type GoalShareChoice,
  type TargetInput,
} from '@/lib/schemas/goals'
import {
  KeyedMeasureNameTaken,
  writeGoalEdit,
  resolveKeyedMeasures,
  writeNewGoal,
  type GoalRows,
  type GoalTargetRow,
} from '@/server/goal-writes'
import { getViewerTimeZone } from '@/server/viewer-zone'

// THREAT MODEL: every export here is a client-callable POST endpoint. Identity
// comes ONLY from auth() inside each function; inputs are strict Zod, so a
// `userId` key is refused. Every read and write binds the session user, and an
// existing measure a target names is read back as the caller's own before the
// write (the composite (measure_id, user_id) FK refuses it in SQL as well).
// A done event is read back as the caller's own too: its FK is not user-scoped.
// On an edit, a target id is honoured only when the owner-bound read of the
// goal's own targets returns it; any other is refused, or removes nothing. A
// target's start is server-decided on an edit: a kept one keeps the stored
// `starts_on`, a new one starts today, and the start the client sent is not stored.
// "Today" (a new goal's startedOn) is the server's clock in the `tz` zone.

interface Failure {
  readonly error: unknown
}
interface GoalSaved {
  readonly data: { readonly id: string }
}
/** `measureIds`: the id each measure the client sent was stored under (its own, or a reused one). */
interface GoalCreated {
  readonly data: { readonly id: string; readonly measureIds: Record<string, string> }
}
interface GoalArchived {
  readonly data: { readonly id: string; readonly archived: boolean }
}
interface ShareLevelSet {
  readonly data: { readonly id: string; readonly shareLevel: GoalShareChoice }
}
interface DoneEventSet {
  readonly data: { readonly goalId: string; readonly eventId: string | null }
}
interface SignedIn {
  readonly userId: string
}
type GoalResult = GoalSaved | Failure
type CreateGoalResult = GoalCreated | Failure
type ArchiveResult = GoalArchived | Failure
type ShareLevelResult = ShareLevelSet | Failure
type DoneEventResult = DoneEventSet | Failure

const UNAUTHORIZED = { error: 'Unauthorized' } as const
const RATE_LIMITED = { error: 'Too many requests' } as const
const NOT_FOUND = { error: GOAL_NOT_FOUND } as const
const GOAL_ARCHIVED = { error: 'Restore this goal to edit it' } as const
const MEASURE_NOT_FOUND = { error: 'Measure not found' } as const
const EVENT_NOT_FOUND = { error: 'Event not found' } as const
const NOT_MILESTONE = { error: 'Only a milestone has a done event' } as const
const NOT_ONE_OFF = { error: 'Pick a one-off event' } as const
const SAVE_FAILED = { error: GOAL_SAVE_FAILED } as const
const NAME_TAKEN = { error: 'A measure with that name already exists' } as const
const ACTIVE_CAP = { error: `You can have ${MAX_ACTIVE_GOALS} active goals` } as const
const MEASURE_CAP = { error: `You can have ${MAX_MEASURES} measures` } as const
/** How often one edit is merged again when another write to the goal comes first. */
const MAX_SAVE_TRIES = 3
const UNIQUE_VIOLATION = '23505'
/** The `measures` unique index on (user_id, lower(name)). */
const MEASURE_NAME_INDEX = 'measures_user_name_idx'

async function signedInUser(): Promise<SignedIn | Failure> {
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

/** The caller's goal while it is not archived: what a write to an editable goal matches. */
function ownActiveGoal(userId: string, id: string): ReturnType<typeof and> {
  return and(ownGoal(userId, id), isNull(goals.archivedAt))
}

async function activeGoalsFull(userId: string): Promise<boolean> {
  const active = await db.$count(goals, and(eq(goals.userId, userId), isNull(goals.archivedAt)))
  return active >= MAX_ACTIVE_GOALS
}

/** Null when every measure the input names exists for the caller (and the cap holds). */
async function measureError(userId: string, input: GoalRows): Promise<Failure | null> {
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
    // One a repeated save already stored is not counted twice.
    const others = and(eq(measures.userId, userId), not(inArray(measures.id, [...fresh])))
    const count = await db.$count(measures, others)
    if (count + fresh.size > MAX_MEASURES) return MEASURE_CAP
  }
  return null
}

/** A new goal's targets carry no `id`; an edit's may name the stored target they edit. */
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

/** What a write names: new measures, and the targets that use them. */
type GoalInput = Pick<CreateGoalInput, 'measures' | 'targets'>

/**
 * The measures to create and the targets to write, once each template measure
 * (one carrying a `key`) is resolved to the caller's existing one, if any.
 */
function resolvedRows(userId: string, input: GoalInput): Promise<GoalRows> {
  return resolveKeyedMeasures(db, userId, {
    measures: input.measures.map((m) => ({
      id: m.id,
      name: m.name,
      dimension: m.dimension,
      freeUnit: m.freeUnit ?? null,
      key: m.key ?? null,
    })),
    targets: input.targets.map(toTargetRow),
  })
}

/**
 * Client measure id → stored id, for every measure the input sent. The targets
 * keep their order through `resolveKeyedMeasures`, so a sent measure's stored
 * id is the one its targets ended up naming (the schema refuses a sent measure no target reads). Nothing here is client-chosen
 * beyond the ids the write itself already accepted.
 */
function storedMeasureIds(input: GoalInput, rows: GoalRows): Record<string, string> {
  const sent = new Set(input.measures.map((m) => m.id))
  return Object.fromEntries(
    input.targets.flatMap((target, index) => {
      const row = rows.targets[index]
      return row !== undefined && sent.has(target.measureId)
        ? [[target.measureId, row.measureId]]
        : []
    }),
  )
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

/**
 * A template measure whose name the caller uses in another dimension: the
 * builder lets a target name a new measure of its own, so that is the way on.
 */
function takenInAnotherDimension(measureName: string): Failure {
  return {
    error:
      `You already have a measure called “${measureName}” that measures something else. ` +
      'On that target, choose “New measure” and give it another name.',
  }
}

function writeFailure(error: unknown, label: string): Failure {
  if (error instanceof KeyedMeasureNameTaken) return takenInAnotherDimension(error.measureName)
  if (isNameClash(error)) return NAME_TAKEN
  logger.error({ error }, `${label} failed`)
  return SAVE_FAILED
}

/** Creates a goal (ongoing or milestone) with its new measures and targets in one atomic batch. */
export async function createGoal(input: unknown): Promise<CreateGoalResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = createGoalSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const startedOn = await viewerToday()
  const { targets, targetDate } = parsed.data
  const badDate =
    targetStartError(targets, startedOn) ??
    targetDateError(targetDate, startedOn) ??
    checkpointsError(targets, { startedOn, targetDate })
  if (badDate) return { error: badDate }
  const { userId } = caller
  if (await activeGoalsFull(userId)) return ACTIVE_CAP

  const goalId = randomUUID()
  let measureIds: Record<string, string>
  try {
    const rows = await resolvedRows(userId, parsed.data)
    measureIds = storedMeasureIds(parsed.data, rows)
    const refused = await measureError(userId, rows)
    if (refused) return refused
    await writeNewGoal(db, {
      userId,
      goalId,
      startedOn,
      now: new Date(),
      title: parsed.data.title,
      kind: parsed.data.kind,
      targetDate: targetDate ?? null,
      templateKeys: parsed.data.templateKeys,
      ...rows,
    })
  } catch (error) {
    return writeFailure(error, 'createGoal')
  }
  revalidateGoals()
  return { data: { id: goalId, measureIds } }
}

/**
 * Writes what one edit changed of a goal the caller owns, and nothing else: the
 * goal fields and targets it names are applied to the goal as stored now
 * (`mergeGoalEdit`), so another page's changes to the rest stay. An edit that
 * no longer fits the stored goal is refused with nothing written. When another
 * write lands between that read and this one, it is read and merged again.
 */
export async function saveGoalChanges(input: unknown): Promise<GoalResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = goalChangesSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const today = await viewerToday()
  const { id } = parsed.data
  try {
    let result: GoalResult | null = null
    for (let tries = 0; result === null && tries < MAX_SAVE_TRIES; tries += 1)
      result = await mergeAndWrite(caller.userId, parsed.data, today)
    if (result === null) throw new Error('The goal kept changing while an edit was saved')
    if ('error' in result) return result
  } catch (error) {
    return writeFailure(error, 'saveGoalChanges')
  }
  revalidateGoals()
  return { data: { id } }
}

/** One try at an edit: null, with nothing written, when the goal changed after it was read. */
async function mergeAndWrite(
  userId: string,
  changes: GoalChanges,
  today: string,
): Promise<GoalResult | null> {
  const { id, measures: newMeasures } = changes
  // The goal is read before its targets: a write between the two is a miss as well.
  const [owned] = await db
    .select({
      kind: goals.kind,
      startedOn: goals.startedOn,
      targetDate: goals.targetDate,
      archivedAt: goals.archivedAt,
      asRead: sql<string>`${goals.updatedAt}::text`,
    })
    .from(goals)
    .where(ownGoal(userId, id))
    .limit(1)
  if (!owned) return NOT_FOUND
  // The edit page is not found for an archived goal; a direct call agrees.
  if (owned.archivedAt !== null) return GOAL_ARCHIVED

  const stored = await db
    .select({
      id: goalTargets.id,
      position: goalTargets.position,
      measureId: goalTargets.measureId,
      label: goalTargets.label,
      kind: goalTargets.kind,
      window: goalTargets.window,
      aggregation: goalTargets.aggregation,
      comparator: goalTargets.comparator,
      value: goalTargets.value,
      valueHi: goalTargets.valueHi,
      baseline: goalTargets.baseline,
      startsOn: goalTargets.startsOn,
      dueOn: goalTargets.dueOn,
    })
    .from(goalTargets)
    .where(and(eq(goalTargets.goalId, id), eq(goalTargets.userId, userId)))
  const merged = mergeGoalEdit(owned, stored, changes, today)
  if ('error' in merged) return merged
  const targets = [...merged.added]
  const rows = await resolvedRows(userId, { measures: newMeasures, targets })
  const refused = await measureError(userId, rows)
  if (refused) return refused
  const written = await writeGoalEdit(db, {
    ...merged,
    userId,
    goalId: id,
    asRead: owned.asRead,
    now: new Date(),
    measures: rows.measures,
    added: rows.targets.map((row, index) => {
      const { id: targetId, position } = targets[index] as (typeof targets)[number]
      return { ...row, id: targetId, position }
    }),
  })
  return written ? { data: { id } } : null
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

/**
 * What the caller's accepted friends see of one of their goals (slice 5):
 * `private` (nothing) or `progress` (its title, status, progress and target
 * date on the caller's profile). The WHERE binds the session user, so someone
 * else's goal id reads as not found and nothing is written.
 */
export async function setGoalShareLevel(input: unknown): Promise<ShareLevelResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = setGoalShareLevelSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { id, shareLevel } = parsed.data

  try {
    const rows = await db
      .update(goals)
      .set({ shareLevel, updatedAt: new Date() })
      .where(ownGoal(caller.userId, id))
      .returning({ id: goals.id })
    if (rows.length === 0) return NOT_FOUND
  } catch (error) {
    logger.error({ error }, 'setGoalShareLevel failed')
    return SAVE_FAILED
  }
  revalidateGoals()
  return { data: { id, shareLevel } }
}

/**
 * Sets a milestone's done event (the race itself; completing it achieves the
 * goal), or clears it with `eventId: null`. The goal is read back as the
 * caller's own milestone and the event as the caller's own one-off, because
 * the `done_event_id` FK alone is not user-scoped; someone else's goal or
 * event reads as not found and nothing is written. An archived goal is refused,
 * set or clear, as `saveGoalChanges` refuses it, and the write itself matches only a
 * goal that is not archived and still a milestone, so one archived or made
 * ongoing after the read is left alone.
 */
export async function setGoalDoneEvent(input: unknown): Promise<DoneEventResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = setGoalDoneEventSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const { userId } = caller
  const { goalId, eventId } = parsed.data

  try {
    const [goal] = await db
      .select({ id: goals.id, kind: goals.kind, archivedAt: goals.archivedAt })
      .from(goals)
      .where(ownGoal(userId, goalId))
      .limit(1)
    if (!goal) return NOT_FOUND
    if (goal.archivedAt !== null) return GOAL_ARCHIVED
    if (goal.kind !== 'milestone') return NOT_MILESTONE
    if (eventId !== null) {
      const [event] = await db
        .select({ id: events.id, seriesId: events.seriesId })
        .from(events)
        .where(and(eq(events.id, eventId), eq(events.userId, userId)))
        .limit(1)
      if (!event) return EVENT_NOT_FOUND
      if (event.seriesId !== null) return NOT_ONE_OFF
    }
    // Still active AND still a milestone: an edit to ongoing since the read
    // cleared the done event, and this write must not put one back (#279).
    const rows = await db
      .update(goals)
      .set({ doneEventId: eventId, updatedAt: new Date() })
      .where(and(ownActiveGoal(userId, goalId), eq(goals.kind, 'milestone')))
      .returning({ id: goals.id })
    if (rows.length === 0) return NOT_FOUND
  } catch (error) {
    logger.error({ error }, 'setGoalDoneEvent failed')
    return SAVE_FAILED
  }
  revalidateGoals()
  return { data: { goalId, eventId } }
}
