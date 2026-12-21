'use server'
import { randomUUID } from 'node:crypto'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { and, eq, inArray, isNull } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, goalTargets, goals, measures } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { logger } from '@/lib/logger'
import { localDateKey } from '@/lib/check-in-prompt'
import {
  DUE_AFTER_START_ERROR,
  MAX_ACTIVE_GOALS,
  MAX_MEASURES,
  archiveGoalSchema,
  changeEndError,
  checkpointsError,
  createGoalSchema,
  editedTargetDateError,
  goalIdSchema,
  isAchievementKind,
  setGoalDoneEventSchema,
  setGoalShareLevelSchema,
  targetDateError,
  targetStartError,
  updateGoalSchema,
  type CreateGoalInput,
  type GoalShareChoice,
  type UpdateGoalInput,
  type UpdateTargetInput,
} from '@/lib/schemas/goals'
import {
  KeyedMeasureNameTaken,
  replaceGoal,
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
// goal's own targets returns it; any other id is treated as a new target. A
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
const NOT_FOUND = { error: 'Goal not found' } as const
const GOAL_ARCHIVED = { error: 'Restore this goal to edit it' } as const
const MEASURE_NOT_FOUND = { error: 'Measure not found' } as const
const EVENT_NOT_FOUND = { error: 'Event not found' } as const
const NOT_MILESTONE = { error: 'Only a milestone has a done event' } as const
const NOT_ONE_OFF = { error: 'Pick a one-off event' } as const
const SAVE_FAILED = { error: 'Failed to save goal' } as const
const NAME_TAKEN = { error: 'A measure with that name already exists' } as const
const ACTIVE_CAP = { error: `You can have ${MAX_ACTIVE_GOALS} active goals` } as const
const MEASURE_CAP = { error: `You can have ${MAX_MEASURES} measures` } as const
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
    const count = await db.$count(measures, eq(measures.userId, userId))
    if (count + fresh.size > MAX_MEASURES) return MEASURE_CAP
  }
  return null
}

/** A new goal's targets carry no `id`; an edit's may name the stored target they edit. */
function toTargetRow(t: UpdateTargetInput): GoalTargetRow {
  return {
    ...(t.id === undefined ? {} : { id: t.id }),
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

type GoalInput = CreateGoalInput | UpdateGoalInput

/** The goal row's own fields, as both writes take them. */
function goalFields(
  input: GoalInput,
): Pick<Parameters<typeof replaceGoal>[1], 'title' | 'kind' | 'targetDate' | 'templateKeys'> {
  return {
    title: input.title,
    kind: input.kind,
    targetDate: input.targetDate ?? null,
    templateKeys: input.templateKeys,
  }
}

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

interface StoredTarget {
  readonly id: string
  readonly measureId: string
  readonly baseline: number | null
  readonly startsOn: string | null
}

/**
 * The targets as an edit writes them (design §2, "Further edge cases"). A sent
 * target naming one of the goal's stored targets, on the same measure, keeps
 * that row, its baseline and its start: the baseline is never re-captured,
 * only captured when the stored target had none, and dropped for a kind that
 * has none; the start is the stored one, whatever was sent. A change of
 * measure, or an id the goal does not hold, is a new target: it starts
 * `today`, so its status and history never reach back to the goal's own start.
 */
function keepStoredTargets(
  sent: readonly GoalTargetRow[],
  stored: readonly StoredTarget[],
  today: string,
): GoalTargetRow[] {
  return sent.map(({ id, ...fresh }) => {
    const own = stored.find((s) => s.id === id)
    if (own === undefined || own.measureId !== fresh.measureId) {
      return { ...fresh, startsOn: today }
    }
    const baseline = isAchievementKind(fresh.kind) ? (own.baseline ?? fresh.baseline) : null
    return { ...fresh, id: own.id, baseline, startsOn: own.startsOn }
  })
}

/** Zod judged each change target against the baseline it was sent; the stored one decides. */
function changeError(targets: readonly GoalTargetRow[]): string | null {
  const errors = targets.flatMap((t) =>
    t.kind === 'change' && t.baseline !== null ? [changeEndError(t.value, t.baseline)] : [],
  )
  return errors.find((error) => error !== null) ?? null
}

/** Zod judged each due date against the start it was sent; the start written decides. */
function dueError(targets: readonly GoalTargetRow[]): string | null {
  const early = targets.some(
    (t) => t.startsOn !== null && t.dueOn !== null && t.startsOn >= t.dueOn,
  )
  return early ? DUE_AFTER_START_ERROR : null
}

/**
 * The rows of an edit: keyed measures resolved, then the goal's own stored
 * targets kept and the new ones started today. Only a kept target carries an `id`.
 */
async function editedRows(
  userId: string,
  input: UpdateGoalInput,
  today: string,
): Promise<GoalRows> {
  const rows = await resolvedRows(userId, input)
  const stored = rows.targets.some((t) => t.id !== undefined)
    ? await db
        .select({
          id: goalTargets.id,
          measureId: goalTargets.measureId,
          baseline: goalTargets.baseline,
          startsOn: goalTargets.startsOn,
        })
        .from(goalTargets)
        .where(and(eq(goalTargets.goalId, input.id), eq(goalTargets.userId, userId)))
    : []
  return { measures: rows.measures, targets: keepStoredTargets(rows.targets, stored, today) }
}

/**
 * What stops an edit's targets, or null. The backfill bound is for a start the
 * client chose, so it judges the new targets only: a kept target's stored
 * start may be older than the bound by now, and the goal stays editable.
 */
function editedTargetError(input: UpdateGoalInput, rows: GoalRows, today: string): string | null {
  const added = input.targets.filter((_, index) => rows.targets[index]?.id === undefined)
  return targetStartError(added, today) ?? changeError(rows.targets) ?? dueError(rows.targets)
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
      ...goalFields(parsed.data),
      ...rows,
    })
  } catch (error) {
    return writeFailure(error, 'createGoal')
  }
  revalidateGoals()
  return { data: { id: goalId, measureIds } }
}

/**
 * Renames a goal, sets its kind and target date and replaces its targets in
 * one atomic batch. A target naming a stored one is edited in place and keeps
 * its stored start; any other is new and starts today (`keepStoredTargets`).
 * A target date the goal already has is saved as it is,
 * even once it has passed; a changed one must be after today and after the
 * goal's own start (the `goals_target_after_start` CHECK). An archived goal is
 * refused: it is restored before it is edited. The read below answers the
 * usual case; `replaceGoal` holds the same rule inside its batch, so a goal
 * archived between the read and the write is refused with nothing written.
 */
export async function updateGoal(input: unknown): Promise<GoalResult> {
  const caller = await signedInUser()
  if ('error' in caller) return caller
  const parsed = updateGoalSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }
  const today = await viewerToday()
  const { userId } = caller
  const { id, targetDate } = parsed.data
  const [owned] = await db
    .select({
      id: goals.id,
      startedOn: goals.startedOn,
      targetDate: goals.targetDate,
      archivedAt: goals.archivedAt,
    })
    .from(goals)
    .where(ownGoal(userId, id))
    .limit(1)
  if (!owned) return NOT_FOUND
  // The edit page is not found for an archived goal; a direct call agrees.
  if (owned.archivedAt !== null) return GOAL_ARCHIVED
  // A checkpoint is dated within the goal, kept or new, wherever a shift left it.
  const badDate =
    editedTargetDateError(targetDate, owned, today) ??
    checkpointsError(parsed.data.targets, { startedOn: owned.startedOn, targetDate })
  if (badDate) return { error: badDate }

  try {
    const rows = await editedRows(userId, parsed.data, today)
    const badTarget = editedTargetError(parsed.data, rows, today)
    if (badTarget) return { error: badTarget }
    const refused = await measureError(userId, rows)
    if (refused) return refused
    const replaced = await replaceGoal(db, {
      userId,
      goalId: id,
      now: new Date(),
      ...goalFields(parsed.data),
      ...rows,
    })
    // Archived or deleted since the read above: the batch wrote nothing.
    if (!replaced) return await goneOrArchived(userId, id)
  } catch (error) {
    return writeFailure(error, 'updateGoal')
  }
  revalidateGoals()
  return { data: { id } }
}

/**
 * Why `replaceGoal` matched no goal after the read found it active: a goal
 * deleted since is gone, one archived since is restored before it is edited.
 */
async function goneOrArchived(userId: string, id: string): Promise<Failure> {
  const [still] = await db.select({ id: goals.id }).from(goals).where(ownGoal(userId, id)).limit(1)
  return still ? GOAL_ARCHIVED : NOT_FOUND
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
 * set or clear, as `updateGoal` refuses it, and the write itself matches only a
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
