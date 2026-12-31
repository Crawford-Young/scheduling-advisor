import { and, asc, desc, eq, gt, inArray, lte, sql, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import type { PgUpdateSetSource } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { storedBlockShares, type DetailBlock } from '@/lib/schemas/detail-blocks'
import { BASE_SLOT } from '@/lib/schemas/series-variants'
import {
  DEFAULT_TIME_ZONE,
  generateSeriesSeeds,
  localDayEnd,
  localDayKeys,
  type GenerationSeries,
  type GenerationWindow,
} from '@/lib/series-generation'
import { SHARING_FIELDS } from '@/lib/series-merge'
import type { SessionPairing } from '@/lib/series-match'
import { levelOf, stricterLevel, type SharingLevel } from '@/lib/session-sharing'
import type { SharedParts } from '@/lib/sharing-strictness'
import { heldTo } from '@/server/core/series-merge-sharing'
import { setByHand } from '@/server/core/sharing-by-hand'
import { withBlocksUnshared, withoutSteppedDetails } from '@/server/core/shared-blocks'

// Which sharing the sessions a rule edit plans take from the upcoming ones they
// stand for, when the save opens the series and keeps those as they are
// (`upcomingSharing`, docs/agents/series-and-habits.md). A PLAIN module like the
// rest of the core (docs/agents/mcp-core.md), never 'use server': every read
// binds the caller's `userId`.

type SeriesRow = (typeof eventSeries)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']

/** What a stored session shares, each block by its id. */
interface StandingShares extends SharedParts {
  readonly details: readonly Pick<DetailBlock, 'id' | 'shared'>[]
}

/** An upcoming session as it stands before the save. */
interface StandingSession {
  readonly id: string
  readonly at: number
  readonly slot: number
  /** The local days it is the session of: its own, and the one it was moved from. */
  readonly days: ReadonlySet<string>
  /** Whether the save removes it. */
  readonly goes: boolean
  /** Whether the person set its sharing (`setByHand`). */
  readonly byHand: boolean
  readonly shares: StandingShares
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
  /** How far the last sessions moved to other days can stand (`reachingMoved`). */
  readonly through: Date | null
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

interface MovedRequest {
  /** The series before the save, and as saved. */
  readonly current: SeriesRow
  readonly next: SeriesRow
  /** The rows the save removes. */
  readonly removed: SQL
  /** Whether it plans every weekday, and not one alone. */
  readonly everyDay: boolean
  readonly window: GenerationWindow
}

interface MovedReach {
  readonly window: GenerationWindow
  /** The end of the days the last removed sessions can go to, or null when each keeps its own. */
  readonly through: Date | null
}

/** How many days after a session its rule has run on every day it has. */
const DAYS_AFTER_WEEKLY = 6
const DAYS_AFTER_MONTHLY = 30

const daySlotKey = (day: string, slot: number): string => `${day}#${slot}`

/**
 * `window`, reaching to where the last sessions of `removed` go: through the
 * local day of the last one, for a later time that day, and where the saved
 * rule leaves one of the last days out, on through the last day of that week or
 * month it adds. So the save makes those itself, from the sessions they stand
 * for, and the series' mark follows. A session counts by the day it was made
 * for, up to the last day the series was generated through. A yearly rule is
 * followed no further than a monthly one. The series' end still stops the
 * generation.
 */
export async function reachingMoved(request: MovedRequest): Promise<MovedReach> {
  const { current, next, removed, everyDay, window } = request
  const zone = current.timeZone ?? DEFAULT_TIME_ZONE
  const madeFor = sql<Date>`coalesce(${events.movedFromAt}, ${events.startAt})`.mapWith(
    events.startAt,
  )
  const generated = localDayEnd(zone, current.generatedThrough ?? window.to)
  const rows = await db
    .select({ at: madeFor })
    .from(events)
    .where(and(removed, lte(madeFor, generated)))
    .orderBy(desc(madeFor))
  const [last] = rows
  if (last === undefined) return { window, through: null }
  const daysAfter =
    next.freq === 'monthly' || next.freq === 'yearly' ? DAYS_AFTER_MONTHLY : DAYS_AFTER_WEEKLY
  const [before, end, after] = [-daysAfter - 1, 0, daysAfter].map((days) =>
    localDayEnd(zone, last.at, days),
  ) as [Date, Date, Date]
  const dayOf = (at: Date): string => [...localDayKeys(zone, [at.getTime()])].join()
  const startsOf = (rule: SeriesRow): Date[] =>
    generateSeriesSeeds({
      series: { ...rule, generatedThrough: null, until: null },
      window: { from: before, to: after },
    }).map(({ startAt }) => startAt)
  const starts = startsOf(next)
  const runs = new Set(starts.map(dayOf))
  const ran = new Set(startsOf(current).map(dayOf))
  const leavesOne = everyDay && rows.some(({ at }) => at > before && !runs.has(dayOf(at)))
  const added = leavesOne ? starts.findLast((at) => at > end && !ran.has(dayOf(at))) : undefined
  const through = added === undefined ? null : localDayEnd(zone, added)
  const to = through ?? end
  return { window: to > window.to ? { from: window.from, to } : window, through }
}

/** Whether there is any of `rows`. */
export async function anySession(rows: SQL): Promise<boolean> {
  const [row] = await db.select({ id: events.id }).from(events).where(rows).limit(1)
  return row !== undefined
}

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
  { current, pairing, through, now }: KeepRequest,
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
    through?.getTime() ?? 0,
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

/** The planned sessions with the upcoming ones each stands for, and those as read. */
interface MatchedSessions {
  readonly sessions: readonly PlannedSession[]
  /** Each upcoming session as `standingAsRead` compares it, by id. */
  readonly asRead: Readonly<Record<string, unknown>>
}

/** Reads the series' upcoming sessions, and which of them each planned one stands for. */
async function matchedSessions(request: KeepRequest): Promise<MatchedSessions> {
  const { current, planned, counted, removed, now } = request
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
      byHand: setByHand(),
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
    const { id, movedFromAt, goes, byHand, seriesSlot, startAt, ...sharing } = row
    const at = startAt!.getTime()
    asRead[id] = { at, ...sharing }
    const shares = { ...sharing, details: storedBlockShares(sharing.details) }
    const level = levelOf(shares)
    return {
      id,
      at,
      slot: seriesSlot,
      days: localDayKeys(zone, [at, ...(movedFromAt === null ? [] : [movedFromAt.getTime()])]),
      goes,
      byHand,
      shares,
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
  return { sessions, asRead }
}

/**
 * `planned`, no row of it sharing more than the upcoming sessions it stands for
 * (`matchSessions`) do now, whatever their status, and marked as set by hand
 * where one of those is. A block such a session does not have counts as
 * unshared. A row that stands for none is new, and shares as planned.
 */
export async function keepUpcomingSharing(request: KeepRequest): Promise<KeptPlan> {
  const { current, bases, removable } = request
  const { sessions, asRead } = await matchedSessions(request)
  const keptBases = new Map(bases)
  const keptRows = sessions.map(({ row, from }) => {
    if (from.size === 0) return row
    const old = [...from]
    const held = {
      ...sharingOnly(row, old.map(({ level }) => level).reduce(stricterLevel, levelOf(row))),
      sharingByHand: row.sharingByHand === true || old.some(({ byHand }) => byHand),
    }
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

/** An upcoming session a planned one on another day stands for. */
export interface HandingSession extends Pick<
  StandingSession,
  'id' | 'slot' | 'byHand' | 'shares' | 'base'
> {
  readonly startAt: Date
}

export interface HandedSessions {
  /** The sessions each planned row takes from, but for those of its own day. */
  readonly from: ReadonlyMap<EventInsert, readonly HandingSession[]>
  /** Fails the save's batch once one of them is no longer as read here; null for none. */
  readonly held: BatchItem<'pg'> | null
}

/**
 * The upcoming sessions that go, or went to another day, and that a planned row on
 * another day than theirs stands for (`matchSessions`): what it takes from
 * the rows of its own day is the caller's already.
 */
export async function sessionsHandedOn(request: KeepRequest): Promise<HandedSessions> {
  const { current, removable } = request
  const { sessions, asRead } = await matchedSessions(request)
  const zone = current.timeZone ?? DEFAULT_TIME_ZONE
  const from = new Map<EventInsert, readonly HandingSession[]>()
  const read: Record<string, unknown> = {}
  for (const session of sessions) {
    const others = [...session.from].filter(({ at }) => !localDayKeys(zone, [at]).has(session.day))
    if (others.length === 0) continue
    for (const { id } of others) read[id] = asRead[id]
    from.set(
      session.row,
      others.map(({ at, ...old }) => ({ ...old, startAt: new Date(at) })),
    )
  }
  const ids = Object.keys(read)
  const held =
    ids.length === 0
      ? null
      : standingAsRead(current.userId, and(removable, inArray(events.id, ids))!, read)
  return { from, held }
}

/**
 * `set`, a write to a series' own rows in place, no part of it sharing more on
 * a row `which` holds than that row does as the UPDATE finds it. A block the row
 * does not have goes in unshared. Any other row takes `set` as it is.
 */
export function heldWhere(
  set: PgUpdateSetSource<typeof events>,
  which: SQL,
): PgUpdateSetSource<typeof events> {
  const held = (kept: SQL, sent: SQL): SQL => sql`case when ${which} then ${kept} else ${sent} end`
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
