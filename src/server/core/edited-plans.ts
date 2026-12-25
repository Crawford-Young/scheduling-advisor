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
import type { SessionPairing } from '@/lib/series-match'
import { variantAt } from '@/lib/series-slots'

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
  /** On a series with several times a day: which session each planned time is. */
  readonly pairing?: SessionPairing
}

interface Carried {
  /** `planned`, each row taking the edited plan of the session it stands for. */
  readonly rows: readonly EventInsert[]
  /** Goes before the DELETE: fails the batch when a row changed since it was read. */
  readonly held: readonly BatchItem<'pg'>[]
}

const blockOf = (details: unknown): ExerciseBlock | null =>
  findExerciseBlock(parseStoredDetails(details, 'event'))

/** What says which plan a session was made with: its start and its time's number. */
interface MadeAt {
  readonly startAt: Date | null
  readonly seriesSlot: number
}

/** The list the row's time of its weekday is made from: its own entry's, else the series'. */
function weekdayTemplate(current: SeriesRow, { startAt, seriesSlot }: MadeAt): DetailBlock[] {
  // Only timed rows are upcoming.
  const { year, month, day } = zonedWallClock(current.timeZone ?? DEFAULT_TIME_ZONE, startAt!)
  const variant = variantAt(current.dayVariants, localWeekday(year, month, day), seriesSlot)
  return parseStoredDetails(variant?.details ?? current.details, 'series')
}

/**
 * Whether a session's plan is its own: recorded as saved on it (`ownPlan`), or,
 * for a plan written before that was recorded, holding an exercise marked as set
 * by hand that the plan of its own time on its own weekday does not say. No
 * other weekday counts, nor another time of the day.
 */
function isOwn(current: SeriesRow, row: MadeAt, block: ExerciseBlock): boolean {
  if (block.ownPlan === true) return true
  const template = weekdayTemplate(current, row)
  return block.plan.routes.some((route) =>
    route.items.some((item) => {
      if (item.edited !== true) return false
      const theirs = findItem(template, route.id, item.id)
      return theirs === undefined || !sameItem(theirs, item)
    }),
  )
}

/** The rows of `read` holding a plan of their own, each with its exercise block. */
function withOwnPlans<Row extends MadeAt & { readonly details: unknown }>(
  current: SeriesRow,
  read: readonly Row[],
): { readonly row: Row; readonly block: ExerciseBlock }[] {
  return read.flatMap((row) => {
    const block = blockOf(row.details)
    return block !== null && isOwn(current, row, block) ? [{ row, block }] : []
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
    .select({
      startAt: events.startAt,
      details: events.details,
      seriesSlot: events.seriesSlot,
    })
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
 * holds a mark. A check-in that steps a dose passes. It locks what the DELETE
 * could take, in id order, as `sharingAsRead` does.
 * It fails as `ruleWriteHeld` does, so the save answers that the series changed.
 */
function plansAsRead({ goes, removable }: RuleEdit, read: PlansRead): BatchItem<'pg'> {
  // Each read once, by name: a far mark takes thousands of rows.
  const own = sql`as_read.own`
  const other = sql`as_read.other`
  const now = handParts()
  const changed = sql<boolean>`(select case when ${own} is not null then ${stamp()} <> ${own}
    else ${goes} and (${other} -> 'ids' <> ${now} -> 'ids'
      or coalesce(${other} -> 'own', '[]'::jsonb) <> ${now} -> 'own' or exists (
      select 1 from jsonb_array_elements(${now} -> 'marked') as mark(item)
      where not coalesce(${other} -> 'marked', '[]'::jsonb) @> jsonb_build_array(mark.item)))
    end from (select ${JSON.stringify(read.own)}::jsonb ->> ${events.id}::text as own,
      ${JSON.stringify(read.others)}::jsonb -> ${events.id}::text as other offset 0) as as_read)`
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
 *
 * With several times a day a session's plan goes to the row it is paired with
 * (`pairing`), never to another time of its day: one the rebuild pairs with no
 * time, its own removed, say, is named. One the pairing leaves out, the session
 * an edit moves itself, has only a row of its own time that no other stands for.
 */
export async function carryEditedPlans(edit: RuleEdit): Promise<Refused | Carried> {
  const { current, planned, goes, agreed, pairing } = edit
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

  const unpaired = new Set(pairing?.unpaired.map(({ id }) => id))
  const paired = new Set([...(pairing?.byStart.values() ?? [])].map(({ id }) => id))
  /** Whether the planned row at that place can stand for the session. */
  const standsFor = (at: number, session: (typeof read)[number]): boolean => {
    if (pairing === undefined) return true
    const row = planned[at]!
    const holder = pairing.byStart.get(row.startAt!.getTime())
    if (holder !== undefined || paired.has(session.id)) return holder?.id === session.id
    return !unpaired.has(session.id) && row.seriesSlot === session.seriesSlot
  }

  /** Takes a free planned row on the session's day, putting its own plan there. */
  const takes = (session: (typeof read)[number]): boolean => {
    const block = blocks.get(session.id)
    const free = (onDate.get(localDate(zone, session.startAt!)) ?? []).flatMap((at) => {
      if (taken.has(at) || !standsFor(at, session)) return []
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
      : [
          {
            id: row.id,
            title: row.title,
            date: localDate(zone, row.startAt!),
            startAt: row.allDay ? null : row.startAt!.toISOString(),
          },
        ],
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
