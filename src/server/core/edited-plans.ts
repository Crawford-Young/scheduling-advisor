// The session plans a person edited, through a rule edit that removes their
// rows and makes new ones (`editRule`, ./series.ts). A plain module, never
// 'use server': it takes a series row the caller read for its owner.
// The rules are in docs/agents/series-and-habits.md.
import { and, asc, eq, or, sql, type SQL } from 'drizzle-orm'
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
import { DEFAULT_TIME_ZONE, zonedWallClock } from '@/lib/series-generation'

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

/** A plan's routes and the order of their exercises: what an edit changes without marking. */
function shapeOf({ plan }: ExerciseBlock): string {
  return JSON.stringify(
    plan.routes.map(({ id, name, items }) => [id, name, items.map((item) => item.id)]),
  )
}

/** The plans a session of the series is made from: its own and each weekday's. */
function templatesOf({ details, dayVariants }: SeriesRow): DetailBlock[][] {
  return [details, ...dayVariants.map((variant) => variant.details)].map((list) =>
    parseStoredDetails(list, 'series'),
  )
}

/** Whether an exercise marked as set by hand says what no plan of the series says. */
function hasOwnExercise({ plan }: ExerciseBlock, templates: readonly DetailBlock[][]): boolean {
  return plan.routes.some((route) =>
    route.items.some(
      (item) =>
        item.edited === true &&
        !templates.some((template) => {
          const theirs = findItem(template, route.id, item.id)
          return theirs !== undefined && sameItem(theirs, item)
        }),
    ),
  )
}

const blockOf = (details: unknown): ExerciseBlock | null =>
  findExerciseBlock(parseStoredDetails(details, 'event'))

/**
 * The rows of `read` holding a plan of their own, each with its exercise block:
 * an exercise changed or added by hand (marked), or exercises removed or moved,
 * which leaves no mark. That last is told from an older series plan by being
 * the one session of the series laid out that way.
 */
async function withOwnPlans<Row extends { readonly id: string; readonly details: unknown }>(
  current: SeriesRow,
  read: readonly Row[],
): Promise<{ readonly row: Row; readonly block: ExerciseBlock }[]> {
  const templates = templatesOf(current)
  const shapes = new Set(
    templates.flatMap((template) => {
      const block = findExerciseBlock(template)
      return block === null ? [] : [shapeOf(block)]
    }),
  )
  const plans = read.flatMap((row) => {
    const block = blockOf(row.details)
    if (block === null) return []
    const marked = hasOwnExercise(block, templates)
    return [{ row, block, marked, shape: shapeOf(block) }]
  })
  const unmarked = plans.filter(({ marked, shape }) => !marked && !shapes.has(shape))
  if (unmarked.length === 0) return plans.filter(({ marked }) => marked)

  const siblings = await db
    .select({ id: events.id, details: events.details })
    .from(events)
    .where(and(eq(events.seriesId, current.id), eq(events.userId, current.userId)))
  const laidOut = siblings.map(({ id, details }) => {
    const block = blockOf(details)
    return { id, shape: block === null ? null : shapeOf(block) }
  })
  const isAlone = (id: string, shape: string): boolean =>
    !laidOut.some((other) => other.id !== id && other.shape === shape)
  return plans.filter(
    ({ row, marked, shape }) => marked || (!shapes.has(shape) && isAlone(row.id, shape)),
  )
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

/** A row's exercises in order, and those marked as set by hand: what a check-in does not move. */
function handParts(): SQL<HandParts> {
  return sql<HandParts>`jsonb_build_object(
    'ids', jsonb_path_query_array(${events.details}, '$[*].plan.routes[*].items[*].id'),
    'marked', jsonb_path_query_array(${events.details}, '$[*].plan.routes[*].items[*] ? (@.edited == true)'))`
}

interface HandParts {
  readonly ids: readonly string[]
  readonly marked: readonly unknown[]
}

/** The read as `plansAsRead` compares it: own plans whole, the other rows by hand. */
interface PlansRead {
  readonly own: Readonly<Record<string, string>>
  readonly others: Readonly<Record<string, HandParts>>
}

/**
 * Fails the batch when a plan this edit takes is not as read: a row with a plan
 * of its own has changed or moved, or another one the edit takes has lost,
 * gained or reordered an exercise, or holds a mark it did not. A check-in that
 * steps a dose passes. It locks what the DELETE could take, in id order, as
 * `sharingAsRead` does.
 */
function plansAsRead({ goes, removable }: RuleEdit, read: PlansRead): BatchItem<'pg'> {
  const own = sql`(${JSON.stringify(read.own)}::jsonb ->> ${events.id}::text)`
  const other = sql`(${JSON.stringify(read.others)}::jsonb -> ${events.id}::text)`
  const now = handParts()
  const changed = sql<boolean>`case when ${own} is not null then ${stamp()} <> ${own}
    else ${goes} and (${other} -> 'ids' <> ${now} -> 'ids' or exists (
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
 * its marks included, one session each. Answers the refusal instead when a
 * session would go with its edited plan and the edit does not agree to it.
 */
export async function carryEditedPlans(edit: RuleEdit): Promise<Refused | Carried> {
  const { current, planned, goes, agreed } = edit
  const read = await db
    .select({
      id: events.id,
      title: events.title,
      startAt: events.startAt,
      details: events.details,
      seriesSlot: events.seriesSlot,
      stamp: stamp(),
      parts: handParts(),
    })
    .from(events)
    .where(goes)
    .orderBy(asc(events.startAt), asc(events.id))
  // No plan to lose or to watch.
  if (read.every((row) => blockOf(row.details) === null)) return { rows: planned, held: [] }

  const zone = current.timeZone ?? DEFAULT_TIME_ZONE
  const rows = [...planned]
  const taken = new Set<number>()
  const lost: EditedPlansRefusal['editedPlans'][number][] = []
  const own = await withOwnPlans(current, read)
  for (const { row, block } of own) {
    // Only timed rows are upcoming.
    const date = localDate(zone, row.startAt!)
    const sameDay = rows.flatMap((next, at) => {
      if (taken.has(at) || !next.startAt || localDate(zone, next.startAt) !== date) return []
      const details = carriedDetails(next.details ?? [], block)
      return details === null ? [] : [{ at, next, details }]
    })
    const to = sameDay.find(({ next }) => next.seriesSlot === row.seriesSlot) ?? sameDay[0]
    if (to === undefined) {
      lost.push({ id: row.id, title: row.title, date })
      continue
    }
    taken.add(to.at)
    rows[to.at] = { ...to.next, details: to.details }
  }

  const agreedIds = new Set(agreed)
  if (lost.some(({ id }) => !agreedIds.has(id))) {
    return { refusal: { error: EDITED_PLANS_ERROR, editedPlans: lost } }
  }
  const ownIds = new Set(own.map(({ row }) => row.id))
  const asRead: PlansRead = {
    own: Object.fromEntries(own.map(({ row }) => [row.id, row.stamp])),
    others: Object.fromEntries(
      read.filter((row) => !ownIds.has(row.id)).map((row) => [row.id, row.parts]),
    ),
  }
  return { rows, held: [plansAsRead(edit, asRead)] }
}
