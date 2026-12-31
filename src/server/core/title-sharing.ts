import { isDeepStrictEqual } from 'node:util'
import { and, asc, eq, gte, or, sql, type Column, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { db } from '@/db'
import { events } from '@/db/schema'
import { parseStoredDetails } from '@/lib/schemas/detail-blocks'
import { BASE_SLOT, type DayVariant } from '@/lib/schemas/series-variants'
import { resolveGenerationWindow, zonedWallClock, zoneOffsets } from '@/lib/series-generation'
import { ALL_WEEKDAYS, daySlots, type SlotTimes } from '@/lib/series-slots'
import { LOOSEST_FIRST } from '@/lib/sharing-strictness'
import { resolveViewerTimeZone } from '@/lib/viewer-time-zone'
import { isOneOfSql, withBlocksUnshared } from '@/server/core/shared-blocks'

// Sharing follows the title (cybond-specs#58, docs/agents/series-and-habits.md,
// "Slots"). A PLAIN module like the rest of the core (docs/agents/mcp-core.md),
// never 'use server': it builds the statements of a caller's own batch.

/** Two starts on one local day are never further apart, a 25-hour day included. */
export const SAME_DAY_REACH_MS = 25 * 60 * 60 * 1000

const MS_PER_SECOND = 1000
const DAY_MS = 24 * 60 * 60 * MS_PER_SECOND
const DAY_SECONDS = DAY_MS / MS_PER_SECOND
/** A clock change moves a start less than this, so one that lands this near midnight may cross it. */
export const CLOCK_CHANGE_REACH_MS = 3 * 60 * 60 * MS_PER_SECOND
/** How far past the last start it knows of a save still tells the day of a session. */
const START_MARGIN_MS = 31 * DAY_MS
/** Past this either way a zone keeps the offset it has there, so no stored start makes a long list. */
const LONGEST_REACH_MS = 50 * 365 * DAY_MS

/** Holds, for the transaction alone, how the sessions stood before the save. */
const STOOD_SETTING = 'cybond.titles_stood'

/** The series as read before the save. */
interface SharedSeries extends SlotTimes {
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly details: unknown
  readonly dayVariants: readonly DayVariant[]
}

/** What a save tells the days of its sessions by. */
interface DayReach {
  /** The zone days are read in, the series' own as stored. */
  readonly zone: string
  readonly now: Date
  /**
   * The latest start of the series as read, the ones a row an edit names has and
   * gets, and any other the save may write before `now` or past the usual horizon
   * (epoch ms).
   */
  readonly startsMs: readonly (number | null)[]
}

interface TitledSave extends DayReach {
  readonly userId: string
  readonly seriesId: string
  readonly before: SharedSeries
  /** The row an edit names, which may be past. */
  readonly editedId?: string
}

interface TitleSharing {
  /** Goes before every statement that writes or removes an occurrence. */
  readonly before: readonly BatchItem<'pg'>[]
  /** Goes after every one of them. */
  readonly after: readonly BatchItem<'pg'>[]
}

/** For a save that gives no session a new title or day. */
export const NO_TITLE_STEP: TitleSharing = { before: [], after: [] }

/** What a save reads of the series' sessions beside the series itself. */
export interface SeriesSessions {
  /** The latest start of any (epoch ms); null for a series with none. */
  readonly lastStartMs: number | null
  /** Whether one is numbered for a time beside the base one, as after the last extra time is removed. */
  readonly holdsExtraTime: boolean
}

/** The columns of `SeriesSessions`, for the read of the series row. */
export function seriesSessions(
  seriesId: string,
  userId: string,
): { readonly [Key in keyof SeriesSessions]: SQL<SeriesSessions[Key]> } {
  const own = sql`from events as other where other.series_id = ${seriesId} and other.user_id = ${userId}`
  return {
    lastStartMs: sql`(select (extract(epoch from max(other.start_at)) * 1000)::float8 ${own})`,
    holdsExtraTime: sql`exists (select 1 ${own} and other.series_slot <> ${BASE_SLOT}::int)`,
  }
}

/**
 * The starts (epoch ms) of the sessions a move of the whole series takes along,
 * for the read of the series row: those to come, but the ones a person fixed one
 * by one, which stay where they are unless the save frees them (`unfixes`).
 */
export function movingStarts(
  seriesId: string,
  userId: string,
  now: Date,
  unfixes: boolean,
): SQL<readonly number[] | null> {
  // The series' own `fixed` by its table's name: alone, it would be the session's.
  return sql`(select json_agg(floor(extract(epoch from other.start_at) * 1000)) from events as other where other.series_id = ${seriesId} and other.user_id = ${userId} and other.status = 'pending' and other.start_at > ${now.toISOString()}::timestamptz and (not other.fixed or event_series.fixed or ${unfixes}::boolean))`
}

/**
 * Whether a session at `startMs` is on the same local day after its wall clock
 * moves by `shiftMs`. Where the clocks change near it, a start that lands near
 * midnight counts as on another day, whichever side the change puts it: a save
 * takes the statements below then, and needs them or not.
 */
export function staysOnDay(zone: string, startMs: number, shiftMs: number): boolean {
  const { hour, minute, second } = zonedWallClock(zone, new Date(startMs))
  const landsMs = Date.UTC(1970, 0, 1, hour, minute, second, startMs % MS_PER_SECOND) + shiftMs
  const changes =
    zoneOffsets(
      zone,
      startMs + Math.min(shiftMs, 0) - DAY_MS,
      startMs + Math.max(shiftMs, 0) + DAY_MS,
    ).from.length > 1
  const margin = changes ? CLOCK_CHANGE_REACH_MS : 0
  return landsMs >= margin && landsMs < DAY_MS - margin
}

function known(startsMs: DayReach['startsMs']): readonly number[] {
  return startsMs.flatMap((start) => start ?? [])
}

/** The earliest start on the local day of any the save writes. */
function firstReached({ now, startsMs }: DayReach): number {
  return Math.min(now.getTime(), ...known(startsMs)) - SAME_DAY_REACH_MS
}

interface LocalDays {
  /** The local day of a start in SQL, in days since 1970; null for none. */
  readonly of: (at: Column | SQL) => SQL
  /** The same of a start known here (epoch ms). */
  readonly ofMs: (startMs: number) => number
}

/**
 * Local days by the offsets the zone has. A stored zone may be a name Postgres
 * was built without, an offset, or none at all (read as UTC,
 * `resolveViewerTimeZone`), so it is never sent one. A start is read as the
 * statement finds it, not as one read before the batch did; one past every
 * offset sent was moved there since, and fails the batch as a commit point does,
 * never counted on a wrong day.
 */
function localDays(reach: DayReach): LocalDays {
  const { zone, now, startsMs } = reach
  const first = firstReached(reach)
  const last =
    Math.max(resolveGenerationWindow(now).to.getTime(), ...known(startsMs)) +
    SAME_DAY_REACH_MS +
    START_MARGIN_MS
  const floor = now.getTime() - LONGEST_REACH_MS
  const ceiling = now.getTime() + LONGEST_REACH_MS
  const { from, seconds } = zoneOffsets(
    resolveViewerTimeZone(zone),
    Math.max(first, floor),
    Math.min(last, ceiling),
  )
  const [begin, ...changes] = from.map((at) => new Date(at).toISOString())
  const bounds = [
    first < floor ? '-infinity' : begin,
    ...changes,
    last > ceiling ? 'infinity' : new Date(last).toISOString(),
  ]
  return {
    of: (at) => {
      const offset = sql`coalesce((${`{${seconds.join()}}`}::int[])[width_bucket(${at}, ${`{${bounds.join()}}`}::timestamptz[])], 1 / (${at} is null)::int)`
      return sql`floor((extract(epoch from ${at}) + ${offset}) / ${DAY_SECONDS}::int)::int`
    },
    ofMs: (startMs) => {
      const index = Math.max(
        from.findLastIndex((at) => at <= startMs),
        0,
      )
      return Math.floor((startMs / MS_PER_SECOND + seconds[index]!) / DAY_SECONDS)
    },
  }
}

/** `at`, or a failed batch when `held`, read over the row's own columns, is not true. */
function whileTrue(at: SQL, held: SQL): SQL {
  return sql`${at} + interval '0' * (1 / (${held})::int)`
}

/**
 * `start` for a session a save writes there without `titleSharing`, since as read
 * it stood on that day already, under `title` when given. One moved to another
 * day or renamed since fails the batch, as a commit point does: written over, it
 * would take a day or a title without the sharing that goes with them.
 */
export function startOnItsDay(reach: DayReach, start: Date, title?: string): SQL {
  const days = localDays(reach)
  const sameDay = sql`${days.of(events.startAt)} is not distinct from ${days.ofMs(start.getTime())}::int`
  return whileTrue(
    sql`${start.toISOString()}::timestamptz`,
    title === undefined ? sameDay : sql`${sameDay} and ${events.title} = ${title}`,
  )
}

/** `moved`, a session's start as a save works it out from the stored one, held to its day as `startOnItsDay` is. */
export function movedOnItsDay(reach: DayReach, moved: SQL): SQL {
  const days = localDays(reach)
  const to = sql`landing.at`
  // Once, by name: a start moved on the wall clock is long to work out.
  return sql`(select ${whileTrue(to, sql`${days.of(to)} is not distinct from ${days.of(events.startAt)}`)} from (select ${moved} as at offset 0) as landing)`
}

/** The blocks the series has unshared, by weekday and time for each that has its own, else under `series`. */
function unsharedBefore({ details, dayVariants }: SharedSeries): SQL {
  const unshared = (list: unknown): string[] =>
    parseStoredDetails(list, 'series').flatMap(({ id, shared }) => (shared ? [] : [id]))
  const own = dayVariants.flatMap((variant) =>
    variant.details === undefined
      ? []
      : [[`${variant.weekday}#${variant.slot ?? BASE_SLOT}`, unshared(variant.details)]],
  )
  return sql`${JSON.stringify({ ...Object.fromEntries(own), series: unshared(details) })}::jsonb`
}

/** The title each time of the series has, by weekday and number. */
function titlesByTime(series: SlotTimes): Readonly<Record<string, string>> {
  return Object.fromEntries(
    ALL_WEEKDAYS.flatMap((weekday) =>
      daySlots(series, weekday).map(({ slot, title }) => [`${weekday}#${slot}`, title]),
    ),
  )
}

/** Whether any time of the series, on any weekday, has another title in `next`. */
export function titlesDiffer(series: SlotTimes, next: SlotTimes): boolean {
  return !isDeepStrictEqual(titlesByTime(series), titlesByTime(next))
}

/**
 * The two statements that hold a session which takes a new title at least as
 * strict as the strictest session with that title on its local day before the
 * save, whatever brought the title and whether either was moved, kept or made
 * anew. One the save puts on another day is held to its title there the same way,
 * a new title or not. A session of the title counts Fixed, begun or checked in
 * too. Its blocks and its location and description count where a person switched
 * them off by hand, as `keepHandCuts` tells: one the series itself did not share
 * is no such cut. A session counts at the level it stood at, one the save itself
 * opens too.
 *
 * The first locks the series' sessions in id order, as `sharingAsRead` does, and
 * keeps how they stood in a setting of the transaction, since a batch hands
 * nothing from one statement to the next. The second reads the sessions as the
 * whole save left them, so it needs no word of what the save did. It only ever
 * makes one stricter, and writes only one that is looser. A title is new to a
 * session that had another, or had it on another day, and to a new row unless its
 * time had that title and a session of that time stood that day under it, at a
 * start no moved session shared. Days are `localDays`'.
 *
 * Sent by every save that changes a title or takes a session onto another day.
 * One that, as read, does neither writes its starts through `startOnItsDay` or
 * `movedOnItsDay` in their place.
 */
export function titleSharing(save: TitledSave): TitleSharing {
  const { userId, seriesId, before, editedId, now } = save
  const day = localDays(save).of(events.startAt)
  const dayOf = sql`(date '1970-01-01' + ${day})`
  const near = and(
    eq(events.seriesId, seriesId),
    eq(events.userId, userId),
    or(
      gte(events.startAt, new Date(firstReached(save))),
      // Moved before all of those since the read, it fails the batch by its day.
      ...(editedId === undefined ? [] : [eq(events.id, editedId)]),
    ),
  )
  const levels = sql`${`{${LOOSEST_FIRST.join()}}`}::text[]`
  const known = unsharedBefore(before)
  const time = sql`(extract(dow from ${dayOf}) || '#' || ${events.seriesSlot})`
  const wasUnshared = sql`coalesce(${known} -> ${time}, ${known} -> 'series')`
  // By the table's name: alone, the start would be the other session's own.
  const besideMoved = sql`exists (select 1 from events as moved where moved.series_id = ${seriesId} and moved.user_id = ${userId} and moved.start_at = events.start_at and moved.moved_from_at is not null and moved.id <> events.id)`
  const standing = db
    .select({
      session: sql`jsonb_build_object(
        'id', ${events.id},
        'day', ${dayOf},
        'slot', ${events.seriesSlot},
        'title', ${events.title},
        'own', ${events.title} = ${JSON.stringify(titlesByTime(before))}::jsonb ->> ${time} and not ${besideMoved},
        'level', array_position(${levels}, ${events.visibility}),
        'locationOff', ${before.locationVisible}::boolean and not ${events.locationVisible},
        'descriptionOff', ${before.descriptionVisible}::boolean and not ${events.descriptionVisible},
        'unshared', jsonb_path_query_array(${events.details}, 'strict $[*] ? ((@.shared == true) is unknown || !(@.shared == true)).id ? (!(@ == $known[*]))', jsonb_build_object('known', ${wasUnshared}), true)
      )`.as('session'),
    })
    .from(events)
    .where(near)
    .orderBy(asc(events.id))
    .for('update')
    .as('standing')
  const stash = db
    .select({
      held: sql`length(set_config(${STOOD_SETTING}, coalesce(jsonb_agg(${standing.session}), '[]')::text, true))`,
    })
    .from(standing)

  const itself = sql`stood.id = ${events.id}`
  const namesake = sql`stood.title = ${events.title}`
  const stoodSessions = sql`jsonb_to_recordset(current_setting(${STOOD_SETTING})::jsonb)`
  const floor = db
    .select({
      id: events.id,
      level: sql`max(stood.level) filter (where ${namesake})`.as('level'),
      locationOff: sql`bool_or(stood."locationOff" and ${namesake})`.as('location_off'),
      descriptionOff: sql`bool_or(stood."descriptionOff" and ${namesake})`.as('description_off'),
      unshared:
        sql`jsonb_path_query_array(jsonb_agg(stood.unshared) filter (where ${namesake}), '$[*][*]')`.as(
          'unshared',
        ),
    })
    .from(events)
    .innerJoin(
      sql`${stoodSessions} as stood(id uuid, day date, slot integer, title text, own boolean, level integer, "locationOff" boolean, "descriptionOff" boolean, unshared jsonb)`,
      // The day alone, so that many sessions are matched by hash and not each with each.
      sql`stood.day = ${dayOf}`,
    )
    .where(near)
    .groupBy(events.id)
    .having(
      and(
        sql`bool_or(${namesake})`,
        sql`not coalesce(bool_or(${itself} and ${namesake}), false)`,
        or(
          sql`${events.id} in (select earlier.id from ${stoodSessions} as earlier(id uuid))`,
          sql`not coalesce(bool_or(${namesake} and stood.own and stood.slot = ${events.seriesSlot}), false)`,
        ),
      ),
    )
    .as('floor')
  const looser = sql`array_position(${levels}, ${events.visibility}) < ${floor.level}`
  const shares = sql`jsonb_path_exists(${events.details}, 'strict $[*] ? (@.shared == true && @.id == $ids[*])', jsonb_build_object('ids', ${floor.unshared}), true)`
  const tightened = db
    .update(events)
    .set({
      visibility: sql`case when ${looser} then (${levels})[${floor.level}] else ${events.visibility} end`,
      locationVisible: sql`${events.locationVisible} and not ${floor.locationOff}`,
      descriptionVisible: sql`${events.descriptionVisible} and not ${floor.descriptionOff}`,
      details: sql`case when ${shares} then ${withBlocksUnshared(events.details, isOneOfSql(sql`${floor.unshared}`))} else ${events.details} end`,
      updatedAt: now,
    })
    .from(floor)
    .where(
      and(
        eq(events.id, floor.id),
        or(
          looser,
          and(eq(events.locationVisible, true), sql`${floor.locationOff}`),
          and(eq(events.descriptionVisible, true), sql`${floor.descriptionOff}`),
          shares,
        ),
      ),
    )
  return { before: [stash], after: [tightened] }
}
