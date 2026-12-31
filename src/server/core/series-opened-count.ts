import { and, count, eq, gt, not, or, sql, type SQL } from 'drizzle-orm'
import { z } from 'zod'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import type { SHARING_FIELDS } from '@/lib/series-merge'
import { showsDetails, type OpenedParts } from '@/lib/sharing-strictness'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { countOpenedSessionsSchema } from '@/lib/schemas/series'
import { openedUpcomingRows, type SeriesRow } from '@/server/core/series'
import { sharingFill } from '@/server/core/series-edit'
import { heldTo } from '@/server/core/series-merge-sharing'
import { notSetByHand } from '@/server/core/sharing-by-hand'

// How many upcoming sessions a series save would open when it shares them too,
// for the question the forms ask before it. A plain module, never
// `'use server'`: `userId` comes from the caller's `auth()`
// (src/server/queries/opened-count.ts). It answers with a number alone, and a save
// decides again for itself (docs/agents/series-and-habits.md).

interface OpenedCounted {
  readonly data: { readonly count: number }
}
interface Refused {
  readonly error: unknown
}
export type OpenedCountResult = OpenedCounted | Refused

const NONE: OpenedCounted = { data: { count: 0 } }

/** The rows the series form's save opens. */
function openedByForm(
  series: SeriesRow,
  opened: OpenedParts,
  changesRule: boolean,
  now: Date,
): SQL | null {
  const ids = opened.sharedBlockIds ?? []
  const after = {
    ...series,
    visibility: opened.visibility ?? series.visibility,
    locationVisible: opened.locationVisible ?? series.locationVisible,
    descriptionVisible: opened.descriptionVisible ?? series.descriptionVisible,
    details: series.details.map((block) =>
      ids.includes(block.id) ? { ...block, shared: true } : block,
    ),
  }
  return openedUpcomingRows(series, after, now, changesRule)
}

/** The row's list has a block with these fields. */
function holdsBlock(block: Partial<DetailBlock>): SQL {
  return sql`${events.details} @> ${JSON.stringify([block])}::jsonb`
}

/**
 * The rows "All in series", asked from `eventId`, opens: those the write
 * (`sharingFill`) would leave sharing more than they do, but for the others set
 * by hand (`notSetByHand`). Under a series that
 * shows details, a share switched on counts on the rows whose own level then
 * shows them (`openedUpcomingRows`).
 */
function openedFromEvent(
  series: SeriesRow,
  eventId: string,
  { sharedBlockIds = [], ...parts }: OpenedParts,
  now: Date,
): SQL | undefined {
  const edited = eq(events.id, eventId)
  const written = sharingFill(parts, eventId, series, [], undefined)
  const taken = {
    visibility: sql`${written.visibility ?? parts.visibility}::text`,
    locationVisible: sql`${written.locationVisible ?? true}::boolean`,
    descriptionVisible: sql`${written.descriptionVisible ?? true}::boolean`,
  }
  const held = heldTo(taken)
  const wasUnshared = new Set(series.details.filter(({ shared }) => !shared).map(({ id }) => id))
  const blocks = sharedBlockIds.map((id) => {
    const shared = holdsBlock({ id, shared: true })
    // Every row takes the list sent, one that has no such block too; of a block
    // the series shares, a row other than the edited one keeps its own off.
    return wasUnshared.has(id) ? not(shared) : and(not(shared), or(edited, not(holdsBlock({ id }))))
  })
  const loosened = (field: (typeof SHARING_FIELDS)[number]): SQL[] =>
    parts[field] === undefined ? [] : [sql`(${held[field]}) is distinct from (${taken[field]})`]
  const switchedOn = or(
    ...loosened('locationVisible'),
    ...loosened('descriptionVisible'),
    ...blocks,
  )
  const own = parts.visibility === undefined ? sql`${events.visibility}` : taken.visibility
  const shown = showsDetails(parts.visibility ?? series.visibility)
    ? [sql`(${own}) in ('public', 'friends')`]
    : []
  const opens = or(...loosened('visibility'), switchedOn && and(switchedOn, ...shown))
  return (
    opens &&
    and(
      eq(events.userId, series.userId),
      eq(events.seriesId, series.id),
      gt(events.startAt, now),
      or(edited, and(eq(events.status, 'pending'), notSetByHand())),
      opens,
    )
  )
}

/** Whether `eventId` is one of the series' own sessions. */
async function isOfSeries(series: SeriesRow, eventId: string): Promise<boolean> {
  const own = and(
    eq(events.id, eventId),
    eq(events.userId, series.userId),
    eq(events.seriesId, series.id),
  )
  const [row] = await db.select({ id: events.id }).from(events).where(own).limit(1)
  return row !== undefined
}

/**
 * How many upcoming sessions of `userId`'s series the save opens when it shares
 * them too: the series form's, or, with `eventId`, "All in series" asked from
 * that event. None for a series or an event that is not theirs.
 */
export async function countOpenedSessionsFor(
  userId: string,
  input: unknown,
): Promise<OpenedCountResult> {
  const parsed = countOpenedSessionsSchema.safeParse(input)
  if (!parsed.success) return { error: z.flattenError(parsed.error) }

  const { seriesId, eventId, changesRule = false, ...opened } = parsed.data
  const [series] = await db
    .select()
    .from(eventSeries)
    .where(and(eq(eventSeries.id, seriesId), eq(eventSeries.userId, userId)))
    .limit(1)
  if (series === undefined) return NONE
  if (eventId !== undefined && !(await isOfSeries(series, eventId))) return NONE
  const now = new Date()
  const rows =
    eventId === undefined
      ? openedByForm(series, opened, changesRule, now)
      : openedFromEvent(series, eventId, opened, now)
  if (!rows) return NONE
  const [row] = await db.select({ count: count() }).from(events).where(rows)
  return { data: { count: Number(row?.count) } }
}
