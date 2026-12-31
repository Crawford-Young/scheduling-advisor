import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { auth } from '@/auth'
import { db } from '@/db'
import {
  checkIns,
  eventSeries,
  events,
  goalSeriesLinks,
  goalTargets,
  goals,
  measureEntries,
  measures,
  users,
  type SHARE_LEVELS,
} from '@/db/schema'
import { localDateKey } from '@/lib/check-in-prompt'
import type { StatusEntry, StatusGoal, StatusTarget } from '@/lib/goals/status'
import { MS_PER_DAY } from '@/lib/iso-date'
import { MAX_ENTRIES_READ, type GoalKind } from '@/lib/schemas/goals'
import { DEFAULT_UNIT_PREFS, type MeasureDimension, type UnitPrefs } from '@/lib/units'
import { unusedMeasure } from '@/server/goal-writes'
import { getViewerTimeZone } from '@/server/viewer-zone'

// Plain module, not `'use server'`: called from server components only.
// OWNER-ONLY (cybond-specs#39): identity comes from `auth()` and every read
// binds the session user. The `...For` reads take a user id instead, for a turn
// of Cy whose caller has no session; only Cy's read (cy-goals.ts) may import
// them, so no friend, profile or search path can reach another person's goals
// or entries.
// The "for: <goal>" labels (Events, the session page) are owner-only too: a
// joined series or goal row is re-bound to the session user in its join.
// The shapes feed `computeTargetStatus` / `rollUpGoal` directly.

export interface OwnerTarget extends StatusTarget {
  readonly id: string
  readonly goalId: string
  readonly measureId: string
  readonly position: number
  readonly label: string
}

/** A series (a habit) linked to a goal, and the measure its check-in asks for. */
export interface OwnerLink {
  readonly seriesId: string
  readonly title: string
  readonly promptMeasureId: string | null
  /** Read with the link, since the measure may no longer be one of the goal's targets. */
  readonly promptMeasureName: string | null
}

/** A milestone's done event (the race itself); completing it achieves the goal. */
export interface OwnerDoneEvent {
  readonly id: string
  readonly title: string
  readonly startAt: Date | null
  readonly endAt: Date | null
  readonly allDay: boolean
  readonly completed: boolean
}

export interface OwnerGoal extends StatusGoal {
  readonly id: string
  readonly title: string
  readonly archivedAt: Date | null
  readonly kind: GoalKind
  /** What the owner's accepted friends see of it (slice 5); only `progress` is shared in v1. */
  readonly shareLevel: (typeof SHARE_LEVELS)[number]
  /** Null when the goal has none (or it was deleted: the FK nulls the id). */
  readonly doneEvent: OwnerDoneEvent | null
  /** In display order. */
  readonly targets: readonly OwnerTarget[]
  /** By series title. */
  readonly links: readonly OwnerLink[]
}

/** A goal a series works toward: the "for: <goal>" label on Events and the session page. */
export interface GoalLabel {
  readonly id: string
  readonly title: string
}

export interface OwnerEntry extends StatusEntry {
  readonly id: string
  readonly source: string
  readonly note: string | null
}

export interface OwnerMeasureSummary {
  readonly id: string
  readonly name: string
  readonly dimension: MeasureDimension
  readonly freeUnit: string | null
}

export interface OwnerMeasure extends OwnerMeasureSummary {
  /** Oldest first, at most `MAX_ENTRIES_READ` (the newest). */
  readonly entries: readonly OwnerEntry[]
}

export interface OwnerGoals {
  /** The viewer's local date (the `tz` cookie zone), the engine's "today". */
  readonly today: string
  readonly prefs: UnitPrefs
  readonly goals: readonly OwnerGoal[]
  /** Every measure the goals' targets read. */
  readonly measures: readonly OwnerMeasure[]
}

export interface OwnerGoalDetail {
  readonly today: string
  readonly prefs: UnitPrefs
  readonly goal: OwnerGoal
  readonly measures: readonly OwnerMeasure[]
}

const goalColumns = {
  id: goals.id,
  title: goals.title,
  startedOn: goals.startedOn,
  targetDate: goals.targetDate,
  archivedAt: goals.archivedAt,
  kind: goals.kind,
  doneEventId: goals.doneEventId,
  shareLevel: goals.shareLevel,
}

const measureColumns = {
  id: measures.id,
  name: measures.name,
  dimension: measures.dimension,
  freeUnit: measures.freeUnit,
}

async function sessionUserId(): Promise<string | null> {
  const session = await auth()
  return session?.user?.id ?? null
}

async function viewerToday(): Promise<string> {
  return localDateKey(new Date(), await getViewerTimeZone())
}

/** The weight and distance units of `userId`, whom the caller has authenticated. */
export async function getUnitPrefsFor(userId: string): Promise<UnitPrefs> {
  const [row] = await db
    .select({ massUnit: users.massUnit, distanceUnit: users.distanceUnit })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
  return row ?? DEFAULT_UNIT_PREFS
}

async function entriesOf(userId: string, measureId: string): Promise<OwnerEntry[]> {
  const rows = await db
    .select({
      id: measureEntries.id,
      value: measureEntries.value,
      localDate: measureEntries.localDate,
      occurredAt: measureEntries.occurredAt,
      createdAt: measureEntries.createdAt,
      source: measureEntries.source,
      note: measureEntries.note,
    })
    .from(measureEntries)
    .where(and(eq(measureEntries.userId, userId), eq(measureEntries.measureId, measureId)))
    .orderBy(
      desc(measureEntries.localDate),
      desc(measureEntries.occurredAt),
      desc(measureEntries.createdAt),
    )
    .limit(MAX_ENTRIES_READ)
  return rows.reverse()
}

interface Loaded {
  readonly goals: OwnerGoal[]
  readonly measures: OwnerMeasure[]
}

/** The caller's goals matching `filter`, with their targets and the measures they read. */
async function loadGoals(userId: string, filter: SQL | undefined): Promise<Loaded> {
  const goalRows = await db
    .select(goalColumns)
    .from(goals)
    .where(and(eq(goals.userId, userId), filter))
    .orderBy(asc(goals.createdAt))
  if (goalRows.length === 0) return { goals: [], measures: [] }
  const goalIds = goalRows.map((g) => g.id)

  const [targetRows, linkRows, doneEvents] = await Promise.all([
    targetsOf(userId, goalIds),
    linksOf(userId, goalIds),
    doneEventsOf(
      userId,
      goalRows.flatMap((g) => (g.doneEventId === null ? [] : [g.doneEventId])),
    ),
  ])
  const measureIds = [...new Set(targetRows.map((t) => t.measureId))]
  const measureRows =
    measureIds.length === 0
      ? []
      : await db
          .select(measureColumns)
          .from(measures)
          .where(and(eq(measures.userId, userId), inArray(measures.id, measureIds)))
  const withEntries = await Promise.all(
    measureRows.map(async (m) => ({ ...m, entries: await entriesOf(userId, m.id) })),
  )
  return {
    goals: goalRows.map(({ doneEventId, ...g }) => ({
      ...g,
      doneEvent: doneEvents.find((e) => e.id === doneEventId) ?? null,
      targets: targetRows.filter((t) => t.goalId === g.id),
      links: linkRows
        .filter((l) => l.goalId === g.id)
        .map(({ seriesId, title, promptMeasureId, promptMeasureName }) => ({
          seriesId,
          title,
          promptMeasureId,
          promptMeasureName,
        })),
    })),
    measures: withEntries,
  }
}

/**
 * The goals' done events. `done_event_id` is a plain FK, so the read binds the
 * caller again: an event that is not theirs is no done event.
 */
async function doneEventsOf(userId: string, eventIds: string[]): Promise<OwnerDoneEvent[]> {
  if (eventIds.length === 0) return []
  const rows = await db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      status: events.status,
    })
    .from(events)
    .where(and(eq(events.userId, userId), inArray(events.id, eventIds)))
  return rows.map(({ status, ...event }) => ({ ...event, completed: status === 'completed' }))
}

function targetsOf(userId: string, goalIds: string[]): Promise<OwnerTarget[]> {
  return db
    .select({
      id: goalTargets.id,
      goalId: goalTargets.goalId,
      measureId: goalTargets.measureId,
      position: goalTargets.position,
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
    .where(and(eq(goalTargets.userId, userId), inArray(goalTargets.goalId, goalIds)))
    .orderBy(asc(goalTargets.position))
}

interface LinkRow extends OwnerLink {
  readonly goalId: string
}

/**
 * The goals' linked series; every join re-binds the series and prompt measure
 * to the caller. A series merged into another is listed only as that one: the
 * merge copied its links there (cybond-specs#57).
 */
function linksOf(userId: string, goalIds: string[]): Promise<LinkRow[]> {
  return db
    .select({
      goalId: goalSeriesLinks.goalId,
      seriesId: goalSeriesLinks.seriesId,
      promptMeasureId: goalSeriesLinks.promptMeasureId,
      promptMeasureName: measures.name,
      title: eventSeries.title,
    })
    .from(goalSeriesLinks)
    .innerJoin(
      eventSeries,
      and(
        eq(eventSeries.id, goalSeriesLinks.seriesId),
        eq(eventSeries.userId, userId),
        isNull(eventSeries.mergedIntoId),
      ),
    )
    .leftJoin(
      measures,
      and(eq(measures.id, goalSeriesLinks.promptMeasureId), eq(measures.userId, userId)),
    )
    .where(and(eq(goalSeriesLinks.userId, userId), inArray(goalSeriesLinks.goalId, goalIds)))
    .orderBy(asc(eventSeries.title))
}

/** The caller's active (unarchived) goals, ready for the status engine; null when signed out. */
export async function getGoals(): Promise<OwnerGoals | null> {
  const userId = await sessionUserId()
  if (userId === null) return null
  return getGoalsFor(userId, await getViewerTimeZone())
}

/** The active goals of `userId`, whom the caller has authenticated, as of today in `timeZone`. */
export async function getGoalsFor(userId: string, timeZone: string): Promise<OwnerGoals> {
  const [prefs, loaded] = await Promise.all([
    getUnitPrefsFor(userId),
    loadGoals(userId, isNull(goals.archivedAt)),
  ])
  return { today: localDateKey(new Date(), timeZone), prefs, ...loaded }
}

export interface ArchivedGoal {
  readonly id: string
  readonly title: string
}

/** The caller's archived goals, newest archive first, for links to restore them; null when signed out. */
export async function getArchivedGoals(): Promise<ArchivedGoal[] | null> {
  const userId = await sessionUserId()
  if (userId === null) return null
  return db
    .select({ id: goals.id, title: goals.title })
    .from(goals)
    .where(and(eq(goals.userId, userId), isNotNull(goals.archivedAt)))
    .orderBy(desc(goals.archivedAt))
}

/** One of the caller's goals, archived or not; null when signed out, unknown or someone else's. */
export async function getGoal(goalId: string): Promise<OwnerGoalDetail | null> {
  if (!z.guid().safeParse(goalId).success) return null
  const userId = await sessionUserId()
  if (userId === null) return null
  const [today, prefs, loaded] = await Promise.all([
    viewerToday(),
    getUnitPrefsFor(userId),
    loadGoals(userId, eq(goals.id, goalId)),
  ])
  const [goal] = loaded.goals
  if (goal === undefined) return null
  return { today, prefs, goal, measures: loaded.measures }
}

/** The caller's weight and distance units (the goal builder's inputs); defaults when signed out. */
export async function getUnitPrefs(): Promise<UnitPrefs> {
  const userId = await sessionUserId()
  if (userId === null) return DEFAULT_UNIT_PREFS
  return getUnitPrefsFor(userId)
}

/**
 * The caller's active goals each of their linked series works toward, keyed by
 * series id, by goal title; {} when signed out. Archived goals are left out.
 */
export async function getGoalLabelsBySeries(): Promise<Record<string, GoalLabel[]>> {
  const userId = await sessionUserId()
  if (userId === null) return {}
  const rows = await db
    .select({ seriesId: goalSeriesLinks.seriesId, id: goals.id, title: goals.title })
    .from(goalSeriesLinks)
    .innerJoin(goals, and(eq(goals.id, goalSeriesLinks.goalId), eq(goals.userId, userId)))
    .where(and(eq(goalSeriesLinks.userId, userId), isNull(goals.archivedAt)))
    .orderBy(asc(goals.title))
  const bySeries: Record<string, GoalLabel[]> = {}
  for (const { seriesId, id, title } of rows) {
    bySeries[seriesId] = [...(bySeries[seriesId] ?? []), { id, title }]
  }
  return bySeries
}

/** The caller's active goals one of their events' series works toward; [] when none. */
export async function getEventGoalLabels(eventId: string): Promise<GoalLabel[]> {
  if (!z.guid().safeParse(eventId).success) return []
  const userId = await sessionUserId()
  if (userId === null) return []
  return db
    .select({ id: goals.id, title: goals.title })
    .from(events)
    .innerJoin(
      goalSeriesLinks,
      and(eq(goalSeriesLinks.seriesId, events.seriesId), eq(goalSeriesLinks.userId, userId)),
    )
    .innerJoin(goals, and(eq(goals.id, goalSeriesLinks.goalId), eq(goals.userId, userId)))
    .where(and(eq(events.id, eventId), eq(events.userId, userId), isNull(goals.archivedAt)))
    .orderBy(asc(goals.title))
}

export interface SeriesOption {
  readonly id: string
  readonly title: string
}

/** The caller's series, id and title, for a goal's "link a habit" picker; never one merged away. */
export async function getLinkableSeries(): Promise<SeriesOption[]> {
  const userId = await sessionUserId()
  if (userId === null) return []
  return db
    .select({ id: eventSeries.id, title: eventSeries.title })
    .from(eventSeries)
    .where(and(eq(eventSeries.userId, userId), isNull(eventSeries.mergedIntoId)))
    .orderBy(asc(eventSeries.title))
}

export interface DoneEventOption {
  readonly id: string
  readonly title: string
  readonly startAt: Date
  readonly endAt: Date | null
  readonly allDay: boolean
}

/** The picker lists this many events at most: the ones nearest the target date. */
export const MAX_DONE_EVENT_OPTIONS = 50

/** The target date's midday (UTC), which the picker measures nearness from. */
const TARGET_DAY_MIDDAY = 'T12:00:00Z'

/**
 * The caller's own one-off events (no series) from a day back onward, for a
 * milestone's "done event" picker. It keeps the `MAX_DONE_EVENT_OPTIONS`
 * nearest `targetDate` (the milestone's due date), so a race months out is
 * listed however busy the weeks before it are, then shows them soonest first.
 * `setGoalDoneEvent` reads the picked event back as the caller's own one-off
 * again before it writes.
 */
export async function getDoneEventOptions(targetDate: string): Promise<DoneEventOption[]> {
  const userId = await sessionUserId()
  if (userId === null) return []
  const target = new Date(`${targetDate}${TARGET_DAY_MIDDAY}`).toISOString()
  const rows = await db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
    })
    .from(events)
    .where(
      and(
        eq(events.userId, userId),
        isNull(events.seriesId),
        gte(events.startAt, new Date(Date.now() - MS_PER_DAY)),
      ),
    )
    .orderBy(
      sql`abs(extract(epoch from (${events.startAt} - ${target}::timestamptz)))`,
      asc(events.startAt),
    )
    .limit(MAX_DONE_EVENT_OPTIONS)
  // `start_at >= ...` never matches an event with no time, so every row has one.
  return (rows as DoneEventOption[]).sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
}

/** The caller's measures (for the goal builder's "existing measure" picker). */
export async function getMeasureList(): Promise<OwnerMeasureSummary[]> {
  const userId = await sessionUserId()
  if (userId === null) return []
  return getMeasureListFor(userId)
}

/** The measures of `userId`, whom the caller has authenticated, by name. */
export async function getMeasureListFor(userId: string): Promise<OwnerMeasureSummary[]> {
  return db
    .select(measureColumns)
    .from(measures)
    .where(eq(measures.userId, userId))
    .orderBy(asc(measures.name))
}

/** An entry as `getEntriesLoggedSinceFor` reads it, with its measure. */
export interface LoggedEntry {
  readonly measureId: string
  readonly measureName: string
  readonly dimension: MeasureDimension
  readonly freeUnit: string | null
  /** In the measure's canonical unit. */
  readonly value: number
  readonly localDate: string
}

/** The entries of `userId`, whom the caller has authenticated, created at `since` or later, oldest first. */
export async function getEntriesLoggedSinceFor(
  userId: string,
  since: Date,
): Promise<LoggedEntry[]> {
  return db
    .select({
      measureId: measureEntries.measureId,
      measureName: measures.name,
      dimension: measures.dimension,
      freeUnit: measures.freeUnit,
      value: measureEntries.value,
      localDate: measureEntries.localDate,
    })
    .from(measureEntries)
    .innerJoin(
      measures,
      and(eq(measures.id, measureEntries.measureId), eq(measures.userId, measureEntries.userId)),
    )
    .where(and(eq(measureEntries.userId, userId), gte(measureEntries.createdAt, since)))
    .orderBy(asc(measureEntries.createdAt), asc(measureEntries.id))
}

/** The caller's measures that no goal and no entry refers to: the ones they may delete. */
export async function getUnusedMeasures(): Promise<OwnerMeasureSummary[]> {
  const userId = await sessionUserId()
  if (userId === null) return []
  return db
    .select(measureColumns)
    .from(measures)
    .where(and(eq(measures.userId, userId), unusedMeasure(db)))
    .orderBy(asc(measures.name))
}

/** A measure a check-in asks for, and the value this event's check-in logged for it. */
export interface CheckInPromptMeasure extends OwnerMeasureSummary {
  /** Canonical; null before this check-in logged one. */
  readonly saved: number | null
}

export interface CheckInMeasurePrompts {
  readonly prefs: UnitPrefs
  /** By event id, by measure name; an event whose series asks for nothing is absent. */
  readonly byEvent: Readonly<Record<string, readonly CheckInPromptMeasure[]>>
}

const NO_PROMPTS: CheckInMeasurePrompts = { prefs: DEFAULT_UNIT_PREFS, byEvent: {} }

/**
 * What each of the caller's events' check-ins asks for: the prompt measures of
 * the caller's ACTIVE goals linked to the event's series, once each, with the
 * value already logged at that event's check-in. Every join re-binds the
 * caller; nothing when signed out.
 */
export async function getCheckInMeasures(
  eventIds: readonly string[],
): Promise<CheckInMeasurePrompts> {
  const ids = eventIds.filter((id) => z.guid().safeParse(id).success)
  if (ids.length === 0) return NO_PROMPTS
  const userId = await sessionUserId()
  if (userId === null) return NO_PROMPTS
  const prompts = await db
    .select({ eventId: events.id, ...measureColumns })
    .from(events)
    .innerJoin(
      goalSeriesLinks,
      and(eq(goalSeriesLinks.seriesId, events.seriesId), eq(goalSeriesLinks.userId, userId)),
    )
    .innerJoin(goals, and(eq(goals.id, goalSeriesLinks.goalId), eq(goals.userId, userId)))
    .innerJoin(
      measures,
      and(eq(measures.id, goalSeriesLinks.promptMeasureId), eq(measures.userId, userId)),
    )
    .where(and(eq(events.userId, userId), inArray(events.id, ids), isNull(goals.archivedAt)))
    .orderBy(asc(measures.name))
  if (prompts.length === 0) return NO_PROMPTS

  const askingIds = [...new Set(prompts.map((p) => p.eventId))]
  const [prefs, savedRows] = await Promise.all([
    getUnitPrefsFor(userId),
    db
      .select({
        eventId: checkIns.eventId,
        measureId: measureEntries.measureId,
        value: measureEntries.value,
      })
      .from(measureEntries)
      .innerJoin(
        checkIns,
        and(eq(checkIns.id, measureEntries.checkInId), eq(checkIns.userId, userId)),
      )
      .where(and(eq(measureEntries.userId, userId), inArray(checkIns.eventId, askingIds))),
  ])
  const byEvent: Record<string, CheckInPromptMeasure[]> = {}
  for (const { eventId, ...measure } of prompts) {
    const asked = (byEvent[eventId] ??= [])
    if (asked.some((m) => m.id === measure.id)) continue
    const saved = savedRows.find((s) => s.eventId === eventId && s.measureId === measure.id)
    asked.push({ ...measure, saved: saved?.value ?? null })
  }
  return { prefs, byEvent }
}
