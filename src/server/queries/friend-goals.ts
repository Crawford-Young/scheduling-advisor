import { and, asc, desc, eq, exists, inArray, isNull, or, sql, type SQL } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events, friendships, goalTargets, goals, measureEntries, measures } from '@/db/schema'
import { localDateKey } from '@/lib/check-in-prompt'
import {
  computeTargetStatus,
  rollUpGoal,
  rollUpTarget,
  type StatusEntry,
  type StatusTarget,
} from '@/lib/goals/status'
import { goalHeadline } from '@/lib/goals/view'
import { MAX_ENTRIES_READ } from '@/lib/schemas/goals'
import type { MeasureDimension } from '@/lib/units'
import { resolveViewerTimeZone } from '@/lib/viewer-time-zone'
import { getStoredTimeZone } from '@/server/queries/user-time-zone'

// The one cross-user goal read (cybond-specs#39 slice 5). A plain module, never
// a server-action file and never client-reachable: only the profile page may
// import it (tests/unit/goals-privacy.test.ts). The viewer comes only from the
// session. A friend's read binds the ACCEPTED friendship into the goals
// query's own WHERE (an EXISTS over both directions), so a stranger, a pending
// request, a removed friend or a row in any other status reads nothing, on the
// next request. Only active goals the owner set to `progress` are read, and
// each leaves as exactly four fields, built one by one: title, status word,
// overall progress and target date. No id, measure, entry, value, note,
// target, reading or linked habit reaches the caller. The done event is read
// as one boolean (its completion achieves a milestone), never as an event.

export interface FriendGoal {
  readonly title: string
  /** The headline word: "On track", "Behind", "Achieved"... */
  readonly status: string
  /** Null for a goal of limits only, or no targets: no percent (#238). */
  readonly progressPercent: number | null
  /** A milestone's date (`YYYY-MM-DD`); null for an ongoing goal. */
  readonly targetDate: string | null
}

interface FriendTarget extends StatusTarget {
  readonly goalId: string
  readonly measureId: string
}

async function sessionUserId(): Promise<string | null> {
  const session = await auth()
  return session?.user?.id ?? null
}

/** An ACCEPTED friendship between the viewer and the goal's owner, in either direction. */
function acceptedFriendOf(viewerId: string): SQL {
  return exists(
    db
      .select({ one: sql`1` })
      .from(friendships)
      .where(
        and(
          eq(friendships.status, 'accepted'),
          or(
            and(eq(friendships.requesterId, viewerId), eq(friendships.addresseeId, goals.userId)),
            and(eq(friendships.requesterId, goals.userId), eq(friendships.addresseeId, viewerId)),
          ),
        ),
      ),
  )
}

/**
 * The goal's done event completed, as one boolean; null when it has none. The
 * event is bound to the goal's OWNER as well as to `done_event_id` (a plain FK,
 * not user-scoped), so someone else's event never achieves the goal. Built as
 * a query rather than a raw template: drizzle leaves a raw template's columns
 * unqualified, which made both sides of the owner bind `events.user_id`.
 */
function doneEventCompleted(): SQL<boolean | null> {
  const done = db
    .select({ completed: eq(events.status, 'completed') })
    .from(events)
    .where(and(eq(events.id, goals.doneEventId), eq(events.userId, goals.userId)))
  return sql<boolean | null>`(${done})`
}

function targetsOf(ownerId: string, goalIds: string[]): Promise<FriendTarget[]> {
  return db
    .select({
      goalId: goalTargets.goalId,
      measureId: goalTargets.measureId,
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
    .where(and(eq(goalTargets.userId, ownerId), inArray(goalTargets.goalId, goalIds)))
    .orderBy(asc(goalTargets.position))
}

/** The newest `MAX_ENTRIES_READ` entries of a measure, oldest first: the engine's inputs only. */
async function entriesOf(ownerId: string, measureId: string): Promise<StatusEntry[]> {
  const rows = await db
    .select({
      value: measureEntries.value,
      localDate: measureEntries.localDate,
      occurredAt: measureEntries.occurredAt,
      createdAt: measureEntries.createdAt,
    })
    .from(measureEntries)
    .where(and(eq(measureEntries.userId, ownerId), eq(measureEntries.measureId, measureId)))
    .orderBy(
      desc(measureEntries.localDate),
      desc(measureEntries.occurredAt),
      desc(measureEntries.createdAt),
    )
    .limit(MAX_ENTRIES_READ)
  return rows.reverse()
}

interface MeasureInputs {
  readonly dimension: MeasureDimension
  readonly entries: readonly StatusEntry[]
}

async function measuresOf(
  ownerId: string,
  targets: readonly FriendTarget[],
): Promise<Map<string, MeasureInputs>> {
  const ids = [...new Set(targets.map((t) => t.measureId))]
  if (ids.length === 0) return new Map()
  const rows = await db
    .select({ id: measures.id, dimension: measures.dimension })
    .from(measures)
    .where(and(eq(measures.userId, ownerId), inArray(measures.id, ids)))
  const loaded = await Promise.all(
    rows.map(
      async (m) =>
        [m.id, { dimension: m.dimension, entries: await entriesOf(ownerId, m.id) }] as const,
    ),
  )
  return new Map(loaded)
}

/**
 * `ownerId`'s active goals shared as `progress`, each as the four fields.
 * `gate` is the friendship condition for a friend's read; the owner's own
 * preview passes none. "Today" is the owner's, from their stored zone: their
 * entries carry their own dates, so a reader's date would drop or add a day.
 */
async function sharedGoals(ownerId: string, gate: SQL | undefined): Promise<FriendGoal[]> {
  const rows = await db
    .select({
      id: goals.id,
      title: goals.title,
      kind: goals.kind,
      startedOn: goals.startedOn,
      targetDate: goals.targetDate,
      doneEventCompleted: doneEventCompleted(),
    })
    .from(goals)
    .where(
      and(
        eq(goals.userId, ownerId),
        eq(goals.shareLevel, 'progress'),
        isNull(goals.archivedAt),
        ...(gate === undefined ? [] : [gate]),
      ),
    )
    .orderBy(asc(goals.createdAt))
  if (rows.length === 0) return []

  const targets = await targetsOf(
    ownerId,
    rows.map((g) => g.id),
  )
  const [byMeasure, ownerZone] = await Promise.all([
    measuresOf(ownerId, targets),
    getStoredTimeZone(ownerId),
  ])
  const today = localDateKey(new Date(), resolveViewerTimeZone(ownerZone))
  return rows.map((goal) => {
    const results = targets
      .filter((t) => t.goalId === goal.id)
      .map((target) => {
        const measure = byMeasure.get(target.measureId)
        const input = {
          target,
          dimension: measure?.dimension ?? 'count',
          goal,
          entries: measure?.entries ?? [],
          today,
        }
        return rollUpTarget(input, computeTargetStatus(input))
      })
    const headline = goalHeadline(
      goal.kind,
      rollUpGoal({
        kind: goal.kind,
        targetDate: goal.targetDate,
        today,
        doneEventCompleted: goal.doneEventCompleted,
        targets: results,
      }),
    )
    return {
      title: goal.title,
      status: headline.statusLabel,
      progressPercent: headline.progressPercent,
      targetDate: goal.targetDate,
    }
  })
}

/**
 * A profile owner's shared goals as the session viewer may see them: rows only
 * for an accepted friend, bound in SQL. Signed out, or the owner themself (who
 * uses `getFriendGoalPreview`), reads nothing.
 */
export async function getFriendGoalProgress(profileUserId: string): Promise<readonly FriendGoal[]> {
  const viewerId = await sessionUserId()
  if (viewerId === null || viewerId === profileUserId) return []
  return sharedGoals(profileUserId, acceptedFriendOf(viewerId))
}

/**
 * "Preview as a friend sees it" (`?as=friend`): the session user's OWN shared
 * goals through the same shaping. Not a cross-user read: its only id is the
 * session's.
 */
export async function getFriendGoalPreview(): Promise<readonly FriendGoal[]> {
  const ownerId = await sessionUserId()
  if (ownerId === null) return []
  return sharedGoals(ownerId, undefined)
}
