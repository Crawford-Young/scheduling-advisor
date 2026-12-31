import { db } from '@/db'
import { events, users } from '@/db/schema'
import { getFriendshipBetween } from '@/server/queries/friends'
import { EVENT_ROW_COLUMNS, type EventRow } from '@/server/row-columns'
import { and, eq, gt, gte, ilike, isNotNull, lt, ne, or } from 'drizzle-orm'
import { allDaySpanIn, type AllDaySpan } from '@/lib/all-day-span'
import { dropMarks } from '@/lib/edited-marks'
import { reportMessage } from '@/lib/report-error'
import { escapeLikePattern } from '@/lib/sql-like'
import { parseStoredDetails, type DetailBlock } from '@/lib/schemas/detail-blocks'
import { zonedWeekBoundsForDay } from '@/lib/weekly-fit'
import { dropInvalidDiagrams } from '@/lib/schemas/exercise-diagram'
import { sessionPlanSchema, type SessionPlan } from '@/lib/schemas/session-plan'

const SINGLE_ROW_LIMIT = 1

export interface ProfileIdentity {
  readonly id: string
  readonly name: string | null
  readonly username: string
  readonly image: string | null
  readonly bio: string | null
  readonly createdAt: Date
  readonly isOwner: boolean
}

/**
 * Single visibility/privacy enforcement point for profile reads. Every read
 * takes `viewerId` so rows a viewer may not see never leave the server.
 *
 * Identity + search were the only surfaces here since A8 (activity-model
 * wave), which trimmed the old tasks-backed streaks/stats/activities/
 * week-view sections. The visibility-w1 wave reintroduces a week view
 * (`getProfileWeekEvents` below), backed by the new events/event_series
 * `visibility` column rather than the retired `tasks` model.
 *
 * The friends wave (T4) extends `getProfileWeekEvents`'s visibility
 * resolution to depend on the viewer/profile-owner relationship. Per-event
 * visibility matrix, by viewer relationship:
 *
 * | viewer      | public | friends | busy | private  |
 * |-------------|--------|---------|------|----------|
 * | owner       | full   | full    | full | full     |
 * | friend      | full   | full    | busy | excluded |
 * | non-friend  | full   | busy    | busy | excluded |
 *
 * `private` stays excluded in the SQL WHERE (unchanged) regardless of
 * friendship status. A `friends`-visibility row is only shown in full to a
 * viewer with an ACCEPTED friendship with the profile owner — `pending`
 * counts as non-friend.
 *
 * Per-detail visibility (cybond-specs#8) applies only inside the `full`
 * cells for a non-owner: the location and description appear only when their
 * `*Visible` flag is on, and only blocks with `shared === true` appear. The
 * owner always sees every detail.
 */
export async function getProfileByUsername(
  viewerId: string,
  username: string,
): Promise<ProfileIdentity | null> {
  const rows = await db
    .select()
    .from(users)
    .where(eq(users.username, username))
    .limit(SINGLE_ROW_LIMIT)
  const row = rows[0]
  if (!row) return null

  return {
    id: row.id,
    name: row.name,
    // The where-equality on users.username guarantees a non-null hit here,
    // even though the column is nullable in the schema.
    username: row.username as string,
    image: row.image,
    bio: row.bio,
    createdAt: row.createdAt,
    isOwner: row.id === viewerId,
  }
}

export interface UserSearchResult {
  readonly id: string
  readonly username: string
  readonly name: string | null
  readonly image: string | null
}

export const SEARCH_RESULT_LIMIT = 20

// Kept as an export here for the search action, which reads both from this file.
export { escapeLikePattern }

export async function searchUsers(
  viewerId: string,
  q: string,
  options?: { readonly excludeSelf?: boolean },
): Promise<readonly UserSearchResult[]> {
  // Self-exclusion is caller intent, not a global truth — the topbar
  // search deliberately shows the viewer their own row, while the
  // add-friend dialog opts out here (in SQL, per this module's
  // single-visibility-enforcement-point contract) so the viewer's row never
  // leaves the server nor consumes one of the result slots.
  const trimmed = q.trim()
  if (trimmed === '') return []

  const pattern = `%${escapeLikePattern(trimmed)}%`

  const rows = await db
    .select()
    .from(users)
    .where(
      and(
        isNotNull(users.username),
        or(ilike(users.username, pattern), ilike(users.name, pattern)),
        ...(options?.excludeSelf === true ? [ne(users.id, viewerId)] : []),
      ),
    )
    .limit(SEARCH_RESULT_LIMIT)

  return rows.map((row) => ({
    id: row.id,
    username: row.username as string,
    name: row.name,
    image: row.image,
  }))
}

type EventRowDb = EventRow

/** A checklist item as another viewer sees it: no item id. */
export interface SharedChecklistItem {
  readonly text: string
  readonly done: boolean
}

/**
 * A detail block as it leaves the server on the profile week view: built
 * field by field per kind, with no `shared` flag and no checklist item ids.
 */
export type SharedDetailBlock =
  SharedNoteBlock | SharedChecklistBlock | SharedLinkBlock | SharedExerciseBlock

interface SharedNoteBlock {
  readonly id: string
  readonly kind: 'note'
  readonly text: string
}

interface SharedChecklistBlock {
  readonly id: string
  readonly kind: 'checklist'
  readonly label: string
  readonly items: readonly SharedChecklistItem[]
}

interface SharedLinkBlock {
  readonly id: string
  readonly kind: 'link'
  readonly label: string
  readonly url: string
}

interface SharedExerciseBlock {
  readonly id: string
  readonly kind: 'exercise'
  readonly plan: SessionPlan
}

export type ProfileWeekEvent = PublicProfileWeekEvent | BusyProfileWeekEvent

interface PublicProfileWeekEvent {
  readonly kind: 'public'
  readonly id: string
  readonly title: string
  readonly startAt: Date
  readonly endAt: Date
  readonly allDay: boolean
  readonly color: string | null
  readonly location: string | null
  readonly description: string | null
  readonly completed: boolean
  readonly details: readonly SharedDetailBlock[]
}

interface BusyProfileWeekEvent {
  readonly kind: 'busy'
  readonly id: string
  readonly startAt: Date
  readonly endAt: Date
}

/**
 * One block in the outgoing shape, FIELD BY FIELD per kind — never a spread,
 * so a key added to a block schema later is not forwarded by accident. The
 * exercise plan is re-parsed through the strict `sessionPlanSchema`, so only
 * known fields survive; a plan that fails the parse yields no block. Before
 * that parse it gets the same diagram repair as every stored read
 * (`dropInvalidDiagrams`, as in `parseStoredDetails`), so a plan whose only
 * flaw is a diagram is shared without it. An unrecognised kind yields nothing.
 */
function toSharedBlock(block: DetailBlock): SharedDetailBlock | null {
  switch (block.kind) {
    case 'note':
      return { id: block.id, kind: 'note', text: block.text }
    case 'checklist':
      return {
        id: block.id,
        kind: 'checklist',
        label: block.label,
        items: block.items.map((item) => ({ text: item.text, done: item.done })),
      }
    case 'link':
      return { id: block.id, kind: 'link', label: block.label, url: block.url }
    case 'exercise': {
      const repaired = dropInvalidDiagrams(block.plan, (path) =>
        reportMessage(`Dropped an invalid diagram from a shared plan at ${path}`),
      )
      const plan = sessionPlanSchema.safeParse(repaired)
      if (plan.success) return { id: block.id, kind: 'exercise', plan: plan.data }
      reportMessage('Shared exercise plan failed the strict parse; dropping it')
      return null
    }
    default:
      return null
  }
}

function toSharedBlocks(blocks: readonly DetailBlock[]): SharedDetailBlock[] {
  // Whether a person set an item by hand is the owner's alone.
  return dropMarks(blocks).flatMap((block) => {
    const shared = toSharedBlock(block)
    return shared === null ? [] : [shared]
  })
}

/**
 * Builds the full public shape FIELD-BY-FIELD — never spread from the db
 * row — per the V6 threat model: this module is the single enforcement
 * point for data about another user's events leaving the server. For a
 * non-owner, a hidden location/description is null and only blocks with
 * `shared === true` are kept (cybond-specs#8); the owner sees every detail.
 * `span` is an all-day row's days in the viewer's zone, sent in place of its
 * stored times.
 */
function toPublicWeekEvent(row: EventRowDb, isOwner: boolean, span?: AllDaySpan): ProfileWeekEvent {
  const blocks = parseStoredDetails(row.details, 'event')
  return {
    kind: 'public',
    id: row.id,
    title: row.title,
    // Guaranteed non-null by the query's isNotNull(startAt/endAt) predicates.
    startAt: span?.start ?? (row.startAt as Date),
    endAt: span?.end ?? (row.endAt as Date),
    allDay: row.allDay,
    color: row.color,
    location: isOwner || row.locationVisible ? row.location : null,
    description: isOwner || row.descriptionVisible ? row.description : null,
    completed: row.status === 'completed',
    details: toSharedBlocks(isOwner ? blocks : blocks.filter((b) => b.shared === true)),
  }
}

/**
 * Sanitizes a `busy`-visibility row down to the three timing fields a
 * non-owner viewer may see — constructed field-by-field, NEVER spread from
 * the row, so title/location/description/color/seriesId never leave the
 * server for a row the viewer isn't fully allowed to see.
 */
function toBusyWeekEvent(row: EventRowDb): ProfileWeekEvent {
  return {
    kind: 'busy',
    id: row.id,
    startAt: row.startAt as Date,
    endAt: row.endAt as Date,
  }
}

/**
 * Viewer-scoped, server-sanitized week of a profile's events — the ONLY
 * query in the app that returns another user's events. Non-owner viewers
 * never receive `private` rows (excluded in the WHERE clause, not filtered
 * in JS after the fact) and only ever see `busy` rows in their sanitized
 * shape, unless they hold an ACCEPTED friendship with the profile owner —
 * see the module doc comment above for the full visibility matrix. The
 * owner sees every row, including their own `private` ones, all mapped to
 * the full public shape (the owner path short-circuits before querying
 * friendship — a viewer can never need a friendship with themself).
 */
export async function getProfileWeekEvents(
  viewerId: string,
  profileUserId: string,
  weekStart: string,
  timeZone: string,
): Promise<readonly ProfileWeekEvent[]> {
  const isOwner = viewerId === profileUserId
  const friendship = isOwner ? null : await getFriendshipBetween(viewerId, profileUserId)
  const relation: ViewerRelation = isOwner
    ? 'owner'
    : friendship?.status === 'accepted'
      ? 'friend'
      : 'non-friend'
  return resolveWeekEvents(profileUserId, relation, weekStart, timeZone)
}

/**
 * "Preview as a friend sees it" (cybond-specs#17): the owner's OWN week
 * through the same resolver, with a synthetic accepted-friend viewer — the
 * matrix's `friend` row, per-detail sharing included. Not a cross-user
 * query: its only id is the owner's (from the session), so it can never
 * read anyone else's rows; `private` rows are excluded in SQL as for any
 * non-owner view.
 */
export async function getFriendPreviewWeekEvents(
  ownerId: string,
  weekStart: string,
  timeZone: string,
): Promise<readonly ProfileWeekEvent[]> {
  return resolveWeekEvents(ownerId, 'friend', weekStart, timeZone)
}

/** The viewer's row in the visibility matrix above. */
type ViewerRelation = 'owner' | 'friend' | 'non-friend'

/** The levels each relation but the owner, who sees every row in full, sees in full. */
const FULL_LEVELS: Readonly<
  Record<Exclude<ViewerRelation, 'owner'>, readonly EventRowDb['visibility'][]>
> = {
  friend: ['public', 'friends'],
  'non-friend': ['public'],
}

/**
 * How far outside the week an all-day row's stored times may lie while its days
 * in the viewer's zone still touch it: under a day and a half, clock changes
 * included. Rows read for nothing are dropped once their days are known.
 */
const ALL_DAY_MARGIN_MS = 2 * 24 * 60 * 60_000

/**
 * The one visibility resolver behind both exports above: a week of
 * `profileUserId`'s events as `relation` may see them. `private` rows are
 * excluded in the SQL WHERE for every relation but the owner, and every row
 * is mapped field by field (`toPublicWeekEvent`/`toBusyWeekEvent`).
 *
 * A timed event, and any row shown as busy, is in every week its stored times
 * overlap: one that ends exactly as the week starts is out, one with no length
 * at the week's first instant is in. An all-day event shown in full is in every
 * week its days in the viewer's zone fall in (`allDaySpanIn`), so those rows are
 * read from a wider window. That window is only for levels `relation` sees in
 * full, in SQL.
 */
async function resolveWeekEvents(
  profileUserId: string,
  relation: ViewerRelation,
  weekStart: string,
  timeZone: string,
): Promise<readonly ProfileWeekEvent[]> {
  // The viewer's Sunday–Saturday in their own zone (#114), never the server's.
  // `weekStart` is a validated 'YYYY-MM-DD' from resolveWeekStart.
  const [year, month, day] = weekStart.split('-').map(Number)
  const { start: from, end: to } = zonedWeekBoundsForDay(timeZone, {
    year: year!,
    month: month! - 1,
    day: day!,
  })
  const isOwner = relation === 'owner'
  const fullLevels = isOwner ? null : FULL_LEVELS[relation]

  const overlapsWeek = and(
    lt(events.startAt, to),
    or(gt(events.endAt, from), gte(events.startAt, from)),
  )
  const allDayNearWeek = [
    eq(events.allDay, true),
    lt(events.startAt, new Date(to.getTime() + ALL_DAY_MARGIN_MS)),
    gte(events.endAt, new Date(from.getTime() - ALL_DAY_MARGIN_MS)),
  ]
  if (fullLevels !== null) {
    allDayNearWeek.push(or(...fullLevels.map((level) => eq(events.visibility, level)))!)
  }

  const conditions = [
    eq(events.userId, profileUserId),
    or(overlapsWeek, and(...allDayNearWeek)),
    isNotNull(events.startAt),
    isNotNull(events.endAt),
  ]
  if (!isOwner) conditions.push(ne(events.visibility, 'private'))

  const rows = await db
    .select(EVENT_ROW_COLUMNS)
    .from(events)
    .where(and(...conditions))

  return rows.flatMap((row) => {
    if (fullLevels !== null && !fullLevels.includes(row.visibility)) return [toBusyWeekEvent(row)]
    if (!row.allDay) return [toPublicWeekEvent(row, isOwner)]
    const span = allDaySpanIn(timeZone, row.startAt as Date, row.endAt as Date)
    return span.start < to && span.end >= from ? [toPublicWeekEvent(row, isOwner, span)] : []
  })
}
