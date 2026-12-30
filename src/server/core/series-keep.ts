import { and, asc, eq, gt, sql, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { storedBlockShares } from '@/lib/schemas/detail-blocks'
import { BASE_SLOT } from '@/lib/schemas/series-variants'
import {
  DEFAULT_TIME_ZONE,
  generateSeriesSeeds,
  localDayKeys,
  type GenerationSeries,
} from '@/lib/series-generation'
import { SHARING_FIELDS } from '@/lib/series-merge'
import type { SessionPairing } from '@/lib/series-match'
import { levelOf, stricterLevel, type SharingLevel } from '@/lib/session-sharing'
import { heldTo } from '@/server/core/series-merge-sharing'
import { withBlocksUnshared, withoutSteppedDetails } from '@/server/core/shared-blocks'

// Which sharing the sessions a rule edit plans take from the upcoming ones they
// stand for, when the save opens the series and keeps those as they are
// (`upcomingSharing`, docs/agents/series-and-habits.md). A PLAIN module like the
// rest of the core (docs/agents/mcp-core.md), never 'use server': every read
// binds the caller's `userId`.

type SeriesRow = (typeof eventSeries)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']

/** An upcoming session as it stands before the save. */
interface StandingSession {
  readonly id: string
  readonly at: number
  readonly slot: number
  /** The local days it is the session of: its own, and the one it was moved from. */
  readonly days: ReadonlySet<string>
  /** Whether the save removes it. */
  readonly goes: boolean
  readonly level: SharingLevel
  /** What it shares without the choice made for it alone. */
  readonly base: SharingLevel
}

/** A planned session, with the upcoming ones it takes its sharing from. */
interface PlannedSession {
  readonly row: EventInsert
  readonly at: number
  readonly day: string
  readonly slot: number
  readonly from: Set<StandingSession>
}

export interface KeepRequest {
  /** The series before the save. */
  readonly current: SeriesRow
  readonly planned: readonly EventInsert[]
  /** What a planned row shares without any choice, where that is not what it shares. */
  readonly bases: ReadonlyMap<EventInsert, SharingLevel>
  /** What a stored row shares without its choice, by id. */
  readonly counted: ReadonlyMap<string, SharingLevel>
  readonly pairing: SessionPairing | undefined
  /** The rows the save removes, and those it could. */
  readonly removed: SQL
  readonly removable: SQL
  readonly now: Date
}

export interface KeptPlan {
  readonly rows: readonly EventInsert[]
  readonly bases: ReadonlyMap<EventInsert, SharingLevel>
  /** Fails the save's batch once a session is no longer as read here. */
  readonly held: BatchItem<'pg'>
}

const daySlotKey = (day: string, slot: number): string => `${day}#${slot}`

/** The day and time of each session the rule as it was would still have made, up to `last`. */
function owedByOldRule(current: GenerationSeries, now: Date, last: number): ReadonlySet<string> {
  if (current.generatedThrough === null) return new Set()
  const seeds = generateSeriesSeeds({
    series: current,
    window: { from: now, to: new Date(last + 1) },
  })
  return new Set(
    seeds.flatMap(({ startAt, seriesSlot }) =>
      [...localDayKeys(current.timeZone, [startAt.getTime()])].map((day) =>
        daySlotKey(day, seriesSlot),
      ),
    ),
  )
}

/** Those of `sessions` that start nearest to `at`: more than one only in a tie. */
function nearestTo<T extends { readonly at: number }>(sessions: readonly T[], at: number): T[] {
  const away = sessions.map((session) => Math.abs(session.at - at))
  const least = Math.min(...away)
  return sessions.filter((_, index) => away[index] === least)
}

/**
 * Gives each planned session the upcoming ones it stands for: the one at its
 * start, the one of its time that day (also one moved off that day), the one it
 * is paired with, and any the save removes that day. A session the save removes
 * with none of its own planned was moved to another day, and nothing says to
 * which. So a planned one that stands for none takes from the nearest of those,
 * up to where the series has sessions, and each of those hands on to the nearest
 * planned one that stands for none, also past there. One the old rule would
 * have made itself, later on, stands for none.
 */
function matchSessions(
  planned: readonly PlannedSession[],
  standing: readonly StandingSession[],
  { current, pairing, now }: KeepRequest,
): void {
  if (planned.length === 0) return
  const left = new Set(standing.filter(({ goes }) => goes))
  for (const session of planned) {
    const paired = pairing?.byStart.get(session.at)?.id
    for (const old of standing) {
      const own = old.slot === session.slot && old.days.has(session.day)
      if (!own && old.at !== session.at && old.id !== paired) continue
      session.from.add(old)
      left.delete(old)
    }
  }
  const moved = [...left]
  if (moved.length === 0) return
  for (const session of planned) {
    for (const old of moved) if (old.days.has(session.day)) session.from.add(old)
  }
  const owed = owedByOldRule(current, now, Math.max(...planned.map(({ at }) => at)))
  const unmatched = planned.filter(
    ({ day, slot, from }) => from.size === 0 && !owed.has(daySlotKey(day, slot)),
  )
  const reach = Math.max(
    current.generatedThrough?.getTime() ?? 0,
    ...standing.map((session) => session.at),
  )
  const takes = unmatched
    .filter(({ at }) => at <= reach)
    .flatMap((session) => nearestTo(moved, session.at).map((old) => [session, old] as const))
  const gives = moved.flatMap((old) =>
    nearestTo(unmatched, old.at).map((session) => [session, old] as const),
  )
  for (const [session, old] of [...takes, ...gives]) session.from.add(old)
}

/** `row`, sharing what `level` allows and no more. */
function sharingOnly(row: EventInsert, level: SharingLevel): EventInsert {
  const { sharedBlockIds, ...parts } = level
  return {
    ...row,
    ...parts,
    details: (row.details ?? []).map((block) =>
      block.shared && !sharedBlockIds.includes(block.id) ? { ...block, shared: false } : block,
    ),
  }
}

/** Fails the batch unless every row `removable` holds stands and shares as `asRead` has it. */
function standingAsRead(
  userId: string,
  removable: SQL,
  asRead: Readonly<Record<string, unknown>>,
): BatchItem<'pg'> {
  const sent = sql`${JSON.stringify(asRead)}::jsonb -> ${events.id}::text`
  // To the millisecond, as a `Date` holds it.
  const stored = sql`jsonb_build_object('at', floor(extract(epoch from ${events.startAt}) * 1000)::bigint, 'visibility', ${events.visibility}, 'locationVisible', ${events.locationVisible}, 'descriptionVisible', ${events.descriptionVisible}, 'details', ${events.details})`
  const standing = db
    .select({
      changed:
        sql<boolean>`${withoutSteppedDetails(sent)} is distinct from ${withoutSteppedDetails(stored)}`.as(
          'changed',
        ),
    })
    .from(events)
    .where(and(eq(events.userId, userId), removable))
    // In id order, as `sharingAsRead` and a day check-in lock them.
    .orderBy(asc(events.id))
    .for('update')
    .as('standing')
  return db
    .select({ held: sql<number>`1 / (count(*) filter (where ${standing.changed}) = 0)::int` })
    .from(standing)
}

/**
 * `planned`, no row of it sharing more than the upcoming sessions it stands for
 * (`matchSessions`) do now, whatever their status. A block such a session does
 * not have counts as unshared. A row that stands for none is new, and shares as
 * planned.
 */
export async function keepUpcomingSharing(request: KeepRequest): Promise<KeptPlan> {
  const { current, planned, bases, counted, removed, removable, now } = request
  const rows = await db
    .select({
      id: events.id,
      startAt: events.startAt,
      movedFromAt: events.movedFromAt,
      seriesSlot: events.seriesSlot,
      visibility: events.visibility,
      locationVisible: events.locationVisible,
      descriptionVisible: events.descriptionVisible,
      details: events.details,
      goes: sql<boolean>`${removed}`,
    })
    .from(events)
    .where(
      and(
        eq(events.seriesId, current.id),
        eq(events.userId, current.userId),
        gt(events.startAt, now),
      ),
    )
    .orderBy(asc(events.startAt), asc(events.id))
  const zone = current.timeZone ?? DEFAULT_TIME_ZONE
  const asRead: Record<string, unknown> = {}
  const standing = rows.map((row): StandingSession => {
    const { id, movedFromAt, goes, seriesSlot, startAt, ...sharing } = row
    const at = startAt!.getTime()
    asRead[id] = { at, ...sharing }
    const level = levelOf({ ...sharing, details: storedBlockShares(sharing.details) })
    return {
      id,
      at,
      slot: seriesSlot,
      days: localDayKeys(zone, [at, ...(movedFromAt === null ? [] : [movedFromAt.getTime()])]),
      goes,
      level,
      base: counted.get(id) ?? level,
    }
  })
  const sessions = planned.map((row): PlannedSession => {
    const at = row.startAt!.getTime()
    const [day] = localDayKeys(zone, [at])
    return { row, at, day: day!, slot: row.seriesSlot ?? BASE_SLOT, from: new Set() }
  })
  matchSessions(sessions, standing, request)
  const keptBases = new Map(bases)
  const keptRows = sessions.map(({ row, from }) => {
    if (from.size === 0) return row
    const old = [...from]
    const held = sharingOnly(row, old.map(({ level }) => level).reduce(stricterLevel, levelOf(row)))
    keptBases.set(
      held,
      old.map(({ base }) => base).reduce(stricterLevel, bases.get(row) ?? levelOf(row)),
    )
    return held
  })
  return {
    rows: keptRows,
    bases: keptBases,
    held: standingAsRead(current.userId, removable, asRead),
  }
}

/**
 * `set`, a write to a series' own rows in place, no part of it sharing more on
 * an upcoming row than that row does as the UPDATE finds it. A block the row
 * does not have goes in unshared. Any other row takes `set` as it is.
 */
export function heldOnUpcoming(
  set: PgUpdateSetSource<typeof events>,
  now: Date,
): PgUpdateSetSource<typeof events> {
  const held = (kept: SQL, sent: SQL): SQL =>
    sql`case when ${gt(events.startAt, now)} then ${kept} else ${sent} end`
  const sentOf = {
    visibility: sql`${set.visibility}::text`,
    locationVisible: sql`${set.locationVisible}::boolean`,
    descriptionVisible: sql`${set.descriptionVisible}::boolean`,
  }
  const levels = heldTo(sentOf)
  const list = Array.isArray(set.details) ? sql`${JSON.stringify(set.details)}::jsonb` : set.details
  const shares = sql`${events.details} @> jsonb_build_array(jsonb_build_object('id', block -> 'id', 'shared', true))`
  return {
    ...set,
    ...Object.fromEntries(
      SHARING_FIELDS.filter((field) => set[field] !== undefined).map((field) => [
        field,
        held(levels[field], sentOf[field]),
      ]),
    ),
    ...(list === undefined
      ? {}
      : {
          details: held(
            sql`coalesce(${withBlocksUnshared(sql`(${list})`, sql`(${shares}) is not true`)}, '[]'::jsonb)`,
            sql`${list}`,
          ),
        }),
  }
}
