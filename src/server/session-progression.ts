// After a check-in on a series session: moves the plan the series holds, and the
// upcoming sessions that follow it, to what the check-in earned. What changes is
// worked out in src/server/session-progression-plan.ts; this file reads and
// writes. A plain module that takes the userId from its caller: never
// 'use server', never client-reachable. The rules are in
// docs/agents/sessions-and-check-ins.md.
import { and, eq, exists, gte, inArray, ne, sql } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, eventSeries, events } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { CheckInResults } from '@/lib/schemas/session-plan'
import { noCheckIn } from '@/server/check-in-kept'
import { seriesFamilyOf, seriesRoot } from '@/server/queries/series-family'
import { SERIES_STAMP } from '@/server/series-stamp'
import { planProgression, type PlannedSession } from './session-progression-plan'

/** Reaches past the seven local days a step looks back on, whatever the clocks do. */
const LOOK_BACK_MS = 8 * 86_400_000

/** What a check-in recorded, on the route it was done on. */
export interface RouteResults {
  readonly routeId: string | null
  readonly results: CheckInResults
}

export interface ProgressionInput {
  readonly userId: string
  readonly eventId: string
  readonly seriesId: string | null
  readonly startAt: Date
  /** The checked-in session's stored details. */
  readonly details: readonly DetailBlock[]
  readonly routeId: string
  readonly results: CheckInResults
  /** What this check-in held before this save; null on a first save. */
  readonly previous: RouteResults | null
  readonly now: Date
}

/** The sessions that go from the same stored list to the same new one, in one write. */
function grouped(sessions: readonly PlannedSession[]): readonly (readonly PlannedSession[])[] {
  const groups = new Map<string, PlannedSession[]>()
  for (const session of sessions) {
    const key = JSON.stringify([session.stored, session.details])
    groups.set(key, [...(groups.get(key) ?? []), session])
  }
  return [...groups.values()]
}

/** Reads, plans and writes once; false when the series changed in between and nothing was written. */
async function progressOnce(input: ProgressionInput): Promise<boolean> {
  const { userId, eventId, startAt } = input
  const isStillSaved = and(
    eq(checkIns.eventId, eventId),
    eq(checkIns.userId, userId),
    eq(checkIns.routeId, input.routeId),
    eq(checkIns.results, input.results),
  )
  // A series merged into another keeps its past sessions and takes no writes: a
  // late check-in on one of them moves the series it was merged up into. Asked
  // of the event each time: undoing a merge deletes the merged series and hands
  // its sessions back, so the id the caller read may be gone.
  const rootOfEvent = seriesRoot(
    sql`(select "e"."series_id" from "events" as "e" where "e"."id" = ${eventId} and "e"."user_id" = ${userId})`,
    userId,
  )
  // No row once another save has replaced this check-in: that one moves the plan.
  const theSeries = and(
    inArray(eventSeries.id, rootOfEvent),
    eq(eventSeries.userId, userId),
    exists(db.select({ id: checkIns.id }).from(checkIns).where(isStillSaved)),
  )
  const [root] = await db.select({ id: eventSeries.id }).from(eventSeries).where(theSeries)
  if (root === undefined) return true

  // Both reads take the id found above: were each to ask for the root again, an
  // Undo between them would plan the sessions of one series on the plan of another.
  const [[series], sessions] = await Promise.all([
    db
      .select({
        id: eventSeries.id,
        timeZone: eventSeries.timeZone,
        weekdays: eventSeries.weekdays,
        startMinutes: eventSeries.startMinutes,
        durationMin: eventSeries.durationMin,
        details: eventSeries.details,
        dayVariants: eventSeries.dayVariants,
        slots: eventSeries.slots,
      })
      .from(eventSeries)
      .where(and(theSeries, eq(eventSeries.id, root.id))),
    db
      .select({
        id: events.id,
        startAt: events.startAt,
        status: events.status,
        details: events.details,
        checkIn: { routeId: checkIns.routeId, results: checkIns.results },
      })
      .from(events)
      .leftJoin(checkIns, and(eq(checkIns.eventId, events.id), eq(checkIns.userId, userId)))
      .where(
        and(
          eq(events.userId, userId),
          // The sessions a merged-away series kept count for the week as well.
          inArray(events.seriesId, seriesFamilyOf([root.id], userId)),
          ne(events.id, eventId),
          gte(events.startAt, new Date(startAt.getTime() - LOOK_BACK_MS)),
        ),
      ),
  ])
  // Merged, handed back or replaced since: the next try finds which.
  if (series === undefined) return false

  const planned = planProgression(
    input,
    series,
    // Never null: the read asks for a start.
    sessions.map((session) => ({ ...session, startAt: session.startAt! })),
  )
  const details = planned.details as typeof series.details
  const { dayVariants } = planned
  const holds = (own: typeof series.details, days: typeof series.dayVariants) =>
    and(
      theSeries,
      eq(eventSeries.id, series.id),
      eq(eventSeries.details, own),
      eq(eventSeries.dayVariants, days),
    )

  // Each write holds only on the values read above, so an edit made meanwhile
  // wins, and a session never goes ahead of a series that did not move.
  const sessionUpdates = grouped(planned.sessions).map((group) =>
    // `updated_at` stays: the import reads a newer one as a person's own edit.
    db
      .update(events)
      .set({ details: group[0]!.details })
      .where(
        and(
          inArray(
            events.id,
            group.map(({ id }) => id),
          ),
          eq(events.userId, userId),
          inArray(events.seriesId, seriesFamilyOf([series.id], userId)),
          eq(events.status, 'pending'),
          noCheckIn(),
          eq(events.details, group[0]!.stored as readonly DetailBlock[]),
          exists(
            db.select({ id: eventSeries.id }).from(eventSeries).where(holds(details, dayVariants)),
          ),
        ),
      ),
  )
  // The series row leads the batch even when its plan stays: the lock waits for a
  // merge, an Undo or another save under way. It is a statement of its own, so the
  // one after it sees what those committed, this check-in replaced included. A
  // guard inside the statement that waits would still answer from before the wait.
  // `no key`: a session inserted into the series meanwhile need not wait for it.
  const lock = db
    .select({ id: eventSeries.id })
    .from(eventSeries)
    .where(and(eq(eventSeries.id, series.id), eq(eventSeries.userId, userId)))
    .for('no key update')
  // No row: what was planned on is no longer there, and the sessions stay too.
  const stands = holds(series.details, series.dayVariants)
  const claim = planned.seriesChanged
    ? db
        .update(eventSeries)
        .set({ details, dayVariants, updatedAt: SERIES_STAMP })
        .where(stands)
        .returning({ id: eventSeries.id })
    : db.select({ id: eventSeries.id }).from(eventSeries).where(stands)
  const [, claimed] = await db.batch([lock, claim, ...sessionUpdates])
  return claimed.length > 0
}

/**
 * Moves the plan of the series, and of the upcoming sessions that follow it, to
 * what the check-in earned. A series edited, merged into another or handed back
 * by an undone merge between the read and the write is read once more. Throws
 * when that is not enough or a query fails: the caller logs it, the check-in is
 * already saved, and saving it again heals it.
 */
export async function progressUpcomingSessions(input: ProgressionInput): Promise<void> {
  if (input.seriesId === null) return
  if (await progressOnce(input)) return
  if (await progressOnce(input)) return
  throw new Error('The series kept changing while its plan was moved')
}
