// The session plans a person edited, through a rule edit that removes their
// rows and makes new ones (`editRule`, ./series.ts). A plain module, never
// 'use server': it takes a series row the caller read for its owner.
// The rules are in docs/agents/series-and-habits.md.
import { and, asc, gte, lte, or, sql, type SQL } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { EDITED_PLANS_ERROR, type EditedPlansRefusal } from '@/lib/edited-plans'
import { findItem, sameItem } from '@/lib/edited-marks'
import {
  detailBlocksSchema,
  findExerciseBlock,
  parseStoredDetails,
  type DetailBlock,
  type ExerciseBlock,
} from '@/lib/schemas/detail-blocks'
import {
  DEFAULT_TIME_ZONE,
  localDayStart,
  localWeekday,
  onStoredSlot,
  wallClockToUtc,
  zonedWallClock,
  type GenerationWindow,
} from '@/lib/series-generation'

type SeriesRow = typeof eventSeries.$inferSelect
type EventInsert = typeof events.$inferInsert

interface RuleEdit {
  /** The series as stored, before this edit. */
  readonly current: SeriesRow
  readonly planned: readonly EventInsert[]
  /** The rows the edit removes or writes over. */
  readonly goes: SQL
  /** Every row its DELETE could come to remove. */
  readonly removable: SQL
  /** The sessions whose edited plan the person agreed to lose. */
  readonly agreed: readonly string[] | undefined
}

interface Carried {
  /** `planned`, each row taking the edited plan of a session on its day. */
  readonly rows: readonly EventInsert[]
  /** Goes before the DELETE: fails the batch when a row changed since it was read. */
  readonly held: readonly BatchItem<'pg'>[]
}

const blockOf = (details: unknown): ExerciseBlock | null =>
  findExerciseBlock(parseStoredDetails(details, 'event'))

/** The list the row's weekday is made from: its own entry's, else the series'. */
function weekdayTemplate(current: SeriesRow, startAt: Date): DetailBlock[] {
  const { year, month, day } = zonedWallClock(current.timeZone ?? DEFAULT_TIME_ZONE, startAt)
  const weekday = localWeekday(year, month, day)
  const variant = current.dayVariants.find((entry) => entry.weekday === weekday)
  return parseStoredDetails(variant?.details ?? current.details, 'series')
}

/**
 * Whether a session's plan is its own: recorded as saved on it (`ownPlan`), or,
 * for a plan written before that was recorded, holding an exercise marked as set
 * by hand that its own weekday's plan does not say. No other weekday counts.
 */
function isOwn(current: SeriesRow, startAt: Date, block: ExerciseBlock): boolean {
  if (block.ownPlan === true) return true
  const template = weekdayTemplate(current, startAt)
  return block.plan.routes.some((route) =>
    route.items.some((item) => {
      if (item.edited !== true) return false
      const theirs = findItem(template, route.id, item.id)
      return theirs === undefined || !sameItem(theirs, item)
    }),
  )
}

/** The rows of `read` holding a plan of their own, each with its exercise block. */
function withOwnPlans<Row extends { readonly startAt: Date | null; readonly details: unknown }>(
  current: SeriesRow,
  read: readonly Row[],
): { readonly row: Row; readonly block: ExerciseBlock }[] {
  return read.flatMap((row) => {
    const block = blockOf(row.details)
    // Only timed rows are upcoming.
    return block !== null && isOwn(current, row.startAt!, block) ? [{ row, block }] : []
  })
}

/** The last millisecond of the local day of `at`. */
function localDayEnd(zone: string, at: Date): Date {
  const { year, month, day } = zonedWallClock(zone, at)
  return new Date(wallClockToUtc(zone, year, month, day + 1, 0, 0, 0, 0).getTime() - 1)
}

/**
 * `window`, reaching to the end of the local day of the last session of
 * `removed` with a plan of its own where that is past it: a save that moves the
 * session later that day still makes it again, to take the plan. It never
 * reaches past the local day of `horizon`: a session further out is not on the
 * new schedule, so the save names it. The series' end date still stops the
 * generation.
 */
export async function reachingOwnPlans(
  current: SeriesRow,
  removed: SQL,
  window: GenerationWindow,
  horizon: Date,
): Promise<GenerationWindow> {
  const zone = current.timeZone ?? DEFAULT_TIME_ZONE
  const read = await db
    .select({ startAt: events.startAt, details: events.details })
    .from(events)
    .where(
      and(
        removed,
        gte(events.startAt, localDayStart(zone, window.to)),
        lte(events.startAt, localDayEnd(zone, horizon)),
      ),
    )
  const starts = withOwnPlans(current, read).map(({ row }) => row.startAt!.getTime())
  if (starts.length === 0) return window
  const reached = localDayEnd(zone, new Date(Math.max(...starts)))
  return { from: window.from, to: new Date(Math.max(window.to.getTime(), reached.getTime())) }
}

/**
 * `planned` with `block` in its exercise block's place, shared only where both
 * were; null when the list cannot hold it.
 */
function carriedDetails(
  planned: readonly DetailBlock[],
  block: ExerciseBlock,
): readonly DetailBlock[] | null {
  const mine = findExerciseBlock(planned)
  const carried = { ...block, shared: block.shared && mine?.shared === true }
  const list =
    mine === null ? [...planned, carried] : planned.map((own) => (own === mine ? carried : own))
  return detailBlocksSchema.safeParse(list).success ? list : null
}

function localDate(zone: string, at: Date): string {
  const { year, month, day } = zonedWallClock(zone, at)
  return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 'YYYY-MM-DD'.length)
}

/** What any later change to a row's plan or time changes. */
function stamp(): SQL<string> {
  return sql<string>`md5(${events.details}::text || ' ' || extract(epoch from ${events.startAt})::text)`
}

/**
 * A row's exercises in order, those marked as set by hand, and whether its plan
 * is recorded as its own: what a check-in does not move.
 */
function handParts(): SQL<HandParts> {
  return sql<HandParts>`jsonb_build_object(
    'ids', jsonb_path_query_array(${events.details}, '$[*].plan.routes[*].items[*].id'),
    'marked', jsonb_path_query_array(${events.details}, '$[*].plan.routes[*].items[*] ? (@.edited == true)'),
    'own', jsonb_path_query_array(${events.details}, '$[*].ownPlan'))`
}

interface HandParts {
  readonly ids: readonly string[]
  readonly marked: readonly unknown[]
  readonly own: readonly boolean[]
}

/** The read as `plansAsRead` compares it: own plans whole, the other rows by hand. */
interface PlansRead {
  readonly own: Readonly<Record<string, string>>
  readonly others: Readonly<Record<string, HandParts>>
}

/**
 * Fails the batch when a plan this edit takes is not as read: a row with a plan
 * of its own has changed or moved, or another one the edit takes has lost,
 * gained or reordered an exercise, holds a mark it did not, or is newly
 * recorded as its own. A row the read did
 * not name (un-fixed since, say) fails it when it is recorded as its own or
 * holds a mark. A check-in that steps a dose passes. It locks what the DELETE could take, in id order, as
 * `sharingAsRead` does.
 */
function plansAsRead({ goes, removable }: RuleEdit, read: PlansRead): BatchItem<'pg'> {
  const own = sql`(${JSON.stringify(read.own)}::jsonb ->> ${events.id}::text)`
  const other = sql`(${JSON.stringify(read.others)}::jsonb -> ${events.id}::text)`
  const now = handParts()
  const changed = sql<boolean>`case when ${own} is not null then ${stamp()} <> ${own}
    else ${goes} and (${other} -> 'ids' <> ${now} -> 'ids'
      or coalesce(${other} -> 'own', '[]'::jsonb) <> ${now} -> 'own' or exists (
      select 1 from jsonb_array_elements(${now} -> 'marked') as mark(item)
      where not coalesce(${other} -> 'marked', '[]'::jsonb) @> jsonb_build_array(mark.item)))
    end`
  const standing = db
    .select({ changed: changed.as('changed_plan') })
    .from(events)
    .where(or(removable, goes))
    .orderBy(asc(events.id))
    .for('update')
    .as('standing_plans')
  return db
    .select({ held: sql<number>`1 / (count(*) filter (where ${standing.changed}) = 0)::int` })
    .from(standing)
}

/** The answer when the edit must not write: it names the sessions. */
interface Refused {
  readonly refusal: EditedPlansRefusal
}

/**
 * Gives each planned row the edited plan of a removed session on its local day,
 * its marks included, one session each. Sessions standing where the rule makes
 * them take their day's row first, edited or not, so one moved by hand onto that
 * day gets only a row none of them stands for. Answers the refusal instead when
 * a session would go with its edited plan and the edit does not agree to it.
 */
export async function carryEditedPlans(edit: RuleEdit): Promise<Refused | Carried> {
  const { current, planned, goes, agreed } = edit
  const read = await db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
      endAt: events.endAt,
      allDay: events.allDay,
      details: events.details,
      seriesSlot: events.seriesSlot,
      stamp: stamp(),
      parts: handParts(),
    })
    .from(events)
    .where(goes)
    .orderBy(asc(events.startAt), asc(events.id))
  const zone = current.timeZone ?? DEFAULT_TIME_ZONE
  const own = withOwnPlans(current, read)
  const blocks = new Map(own.map(({ row, block }) => [row.id, block]))
  const rows = [...planned]
  const taken = new Set<number>()
  // Where the planned rows of each local date stand: a far mark plans thousands.
  const onDate = new Map<string, number[]>()
  planned.forEach(({ startAt }, at) => {
    if (!startAt) return
    const date = localDate(zone, startAt)
    const found = onDate.get(date)
    if (found) found.push(at)
    else onDate.set(date, [at])
  })

  /** Takes a free planned row on the session's day, putting its own plan there. */
  const takes = (session: (typeof read)[number]): boolean => {
    const block = blocks.get(session.id)
    const free = (onDate.get(localDate(zone, session.startAt!)) ?? []).flatMap((at) => {
      if (taken.has(at)) return []
      const next = rows[at]!
      if (block === undefined) return [{ at, next }]
      const details = carriedDetails(next.details ?? [], block)
      return details === null ? [] : [{ at, next: { ...next, details } }]
    })
    const to = free.find(({ next }) => next.seriesSlot === session.seriesSlot) ?? free[0]
    if (to === undefined) return false
    taken.add(to.at)
    rows[to.at] = to.next
    return true
  }

  const standing = read.filter((row) => onStoredSlot(current, row))
  // At one time, the session without a plan of its own goes first.
  const claims = [
    ...standing.filter((row) => !blocks.has(row.id)),
    ...standing.filter((row) => blocks.has(row.id)),
  ]
  const placed = new Set(claims.filter(takes).map((row) => row.id))
  const lost = own.flatMap(({ row }) =>
    placed.has(row.id) || takes(row)
      ? []
      : [{ id: row.id, title: row.title, date: localDate(zone, row.startAt!) }],
  )

  const agreedIds = new Set(agreed)
  if (lost.some(({ id }) => !agreedIds.has(id))) {
    return { refusal: { error: EDITED_PLANS_ERROR, editedPlans: lost } }
  }
  const asRead: PlansRead = {
    own: Object.fromEntries(own.map(({ row }) => [row.id, row.stamp])),
    others: Object.fromEntries(
      read.filter((row) => !blocks.has(row.id)).map((row) => [row.id, row.parts]),
    ),
  }
  return { rows, held: [plansAsRead(edit, asRead)] }
}
