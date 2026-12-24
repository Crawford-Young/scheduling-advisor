import { and, asc, between, eq, gte, or, sql, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { db } from '@/db'
import { events } from '@/db/schema'
import { parseStoredDetails } from '@/lib/schemas/detail-blocks'
import { BASE_SLOT, type DayVariant } from '@/lib/schemas/series-variants'
import { ALL_WEEKDAYS, daySlots, type SlotTimes } from '@/lib/series-slots'
import { LOOSEST_FIRST } from '@/lib/sharing-strictness'
import { isOneOfSql, withBlocksUnshared } from '@/server/core/shared-blocks'

// Sharing follows the title (cybond-specs#58, docs/agents/series-and-habits.md,
// "Slots"). A PLAIN module like the rest of the core (docs/agents/mcp-core.md),
// never 'use server': it builds the statements of a caller's own batch.

/** Two starts on one local day are never further apart, a 25-hour day included. */
export const SAME_DAY_REACH_MS = 25 * 60 * 60 * 1000

/** Holds, for the transaction alone, how the sessions stood before the save. */
const STOOD_SETTING = 'cybond.titles_stood'

/** The series as read before the save. */
interface SharedSeries extends SlotTimes {
  readonly locationVisible: boolean
  readonly descriptionVisible: boolean
  readonly details: unknown
  readonly dayVariants: readonly DayVariant[]
}

interface TitledSave {
  readonly userId: string
  readonly seriesId: string
  readonly before: SharedSeries
  /** Whether the save may bring a session a title another had: see `holdsLeftTime`. */
  readonly passes: boolean
  /** The zone days are read in, the series' own. */
  readonly zone: string
  readonly now: Date
  /** The start of the row an edit names, which may be past. */
  readonly editedStart?: Date | null
}

interface TitleSharing {
  /** Goes before every statement that writes or removes an occurrence. */
  readonly before: readonly BatchItem<'pg'>[]
  /** Goes after every one of them. */
  readonly after: readonly BatchItem<'pg'>[]
}

/**
 * Whether a series holds a session numbered for a time beside its base one, or
 * two sessions on one local day, as it may after the last of its extra times is
 * removed or a session is moved by hand. The number alone does not tell: a
 * rebuild gives a session that stays the number of the time now at its start, so
 * both of a day may be numbered 0. Read with the series: one with neither, and no
 * extra time, is sent none of the statements below.
 *
 * Every save of a series reads this, so a stored zone Postgres refuses (an older
 * offset such as `-0500`) must not stop it: only a zone written as a name is read,
 * and a series in any other counts its session numbers alone.
 */
export function holdsLeftTime(seriesId: string, userId: string): SQL<boolean> {
  // 'UTC' is `DEFAULT_TIME_ZONE`, and the pattern is `ZONE_NAME_START`.
  const zone = sql`coalesce(event_series.time_zone, 'UTC')`
  const day = sql`case when ${zone} ~ '^[A-Za-z]' then (other.start_at at time zone ${zone})::date end`
  return sql<boolean>`exists (select from events as other where other.series_id = ${seriesId} and other.user_id = ${userId} group by ${day} having count(${day}) > 1 or bool_or(other.series_slot <> ${BASE_SLOT}))`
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

/** The title each time of the series had, by weekday and number. */
function titlesBefore(before: SlotTimes): SQL {
  const titles = ALL_WEEKDAYS.flatMap((weekday) =>
    daySlots(before, weekday).map(({ slot, title }) => [`${weekday}#${slot}`, title]),
  )
  return sql`${JSON.stringify(Object.fromEntries(titles))}::jsonb`
}

/**
 * The two statements that hold a session which takes a new title at least as
 * strict as the strictest session with that title on its local day before the
 * save, whatever brought the title and whether either was moved, kept or made
 * anew. A session of the title counts Fixed, begun or checked in too. Its blocks
 * and its location and description count where a person switched them off by
 * hand, as `keepHandCuts` tells: one the series itself did not share is no such
 * cut. A session counts at the level it stood at, one the save itself opens too.
 *
 * The first locks the series' sessions in id order, as `sharingAsRead` does, and
 * keeps how they stood in a setting of the transaction, since a batch hands
 * nothing from one statement to the next. The second reads the sessions as the
 * whole save left them, so it needs no word of what the save did. It only ever
 * makes one stricter, and writes only one that is looser. A title is new to a
 * session that had another, and to a new row unless its time had that title and
 * a session of that time stood that day under it.
 *
 * Neither is sent where no title can pass from one session to another.
 */
export function titleSharing({
  userId,
  seriesId,
  before,
  passes,
  zone,
  now,
  editedStart,
}: TitledSave): TitleSharing {
  if (!passes) return { before: [], after: [] }
  const dayOf = sql`(${events.startAt} at time zone ${zone})::date`
  const near = and(
    eq(events.seriesId, seriesId),
    eq(events.userId, userId),
    or(
      gte(events.startAt, new Date(now.getTime() - SAME_DAY_REACH_MS)),
      ...(editedStart
        ? [
            between(
              events.startAt,
              new Date(editedStart.getTime() - SAME_DAY_REACH_MS),
              new Date(editedStart.getTime() + SAME_DAY_REACH_MS),
            ),
          ]
        : []),
    ),
  )
  const levels = sql`${`{${LOOSEST_FIRST.join()}}`}::text[]`
  const known = unsharedBefore(before)
  const time = sql`(extract(dow from ${dayOf}) || '#' || ${events.seriesSlot})`
  const wasUnshared = sql`coalesce(${known} -> ${time}, ${known} -> 'series')`
  const standing = db
    .select({
      session: sql`jsonb_build_object(
        'id', ${events.id},
        'day', ${dayOf},
        'slot', ${events.seriesSlot},
        'title', ${events.title},
        'own', ${events.title} = ${titlesBefore(before)} ->> ${time},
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
  const namesake = sql`(stood.title = ${events.title} and stood.day = ${dayOf})`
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
      sql`jsonb_to_recordset(current_setting(${STOOD_SETTING})::jsonb) as stood(id uuid, day date, slot integer, title text, own boolean, level integer, "locationOff" boolean, "descriptionOff" boolean, unshared jsonb)`,
      or(itself, sql`stood.day = ${dayOf}`),
    )
    .where(near)
    .groupBy(events.id)
    .having(
      and(
        sql`bool_or(${namesake})`,
        sql`not bool_or(${itself} and stood.title = ${events.title})`,
        or(
          sql`bool_or(${itself})`,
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
