// URL state of the Events table (pure, client-safe): search, filters, sort and
// page live in `?q=&type=&tracking=&sort=&dir=&page=`, so a view is a link and
// the server reads exactly what the controls show. Every param is user input:
// each one is validated on its own and falls back to its default, so a stray
// or repeated param never breaks the page.
import { z } from 'zod'

export const EVENTS_PATH = '/events'
/** Rows per page; fixed server-side, so no request can ask for more. */
export const EVENTS_PAGE_SIZE = 20
export const MAX_EVENTS_SEARCH_LENGTH = 100
/** Up to five digits; a page past the last one is clamped by the query. */
const PAGE_PATTERN = /^[1-9]\d{0,4}$/

export const EVENT_TYPE_FILTERS = ['all', 'repeating', 'one-off'] as const
export const TRACKING_FILTERS = ['all', 'tracked', 'untracked'] as const
export const EVENT_SORT_KEYS = ['title', 'type', 'when'] as const
const SORT_DIRECTIONS = ['asc', 'desc'] as const

export type EventTypeFilter = (typeof EVENT_TYPE_FILTERS)[number]
export type TrackingFilter = (typeof TRACKING_FILTERS)[number]
export type EventSortKey = (typeof EVENT_SORT_KEYS)[number]
export type SortDirection = (typeof SORT_DIRECTIONS)[number]

export interface EventsView {
  readonly q: string
  readonly type: EventTypeFilter
  readonly tracking: TrackingFilter
  readonly sort: EventSortKey
  readonly dir: SortDirection
  readonly page: number
}

export const DEFAULT_EVENTS_VIEW: EventsView = {
  q: '',
  type: 'all',
  tracking: 'all',
  // What comes next first (#757): `getEventTable` orders upcoming items by
  // their next start, then the past and completed ones.
  sort: 'when',
  dir: 'asc',
  page: 1,
}

export type EventsSearchParams = Readonly<Record<string, string | readonly string[] | undefined>>

const eventsViewSchema = z.object({
  q: z
    .string()
    .trim()
    .transform((value) => value.slice(0, MAX_EVENTS_SEARCH_LENGTH))
    .catch(DEFAULT_EVENTS_VIEW.q),
  type: z.enum(EVENT_TYPE_FILTERS).catch(DEFAULT_EVENTS_VIEW.type),
  tracking: z.enum(TRACKING_FILTERS).catch(DEFAULT_EVENTS_VIEW.tracking),
  sort: z.enum(EVENT_SORT_KEYS).catch(DEFAULT_EVENTS_VIEW.sort),
  dir: z.enum(SORT_DIRECTIONS).catch(DEFAULT_EVENTS_VIEW.dir),
  page: z.string().regex(PAGE_PATTERN).transform(Number).catch(DEFAULT_EVENTS_VIEW.page),
})

/** The view a URL asks for; a missing, repeated or unknown value is that field's default. */
export function parseEventsView(params: EventsSearchParams): EventsView {
  return eventsViewSchema.parse({
    q: params.q,
    type: params.type,
    tracking: params.tracking,
    sort: params.sort,
    dir: params.dir,
    page: params.page,
  })
}

/** `/events` plus only the params that differ from the default view. */
export function eventsViewHref(view: EventsView): string {
  const params = new URLSearchParams()
  for (const key of ['q', 'type', 'tracking', 'sort', 'dir', 'page'] as const) {
    if (view[key] !== DEFAULT_EVENTS_VIEW[key]) params.set(key, String(view[key]))
  }
  const query = params.toString()
  return query ? `${EVENTS_PATH}?${query}` : EVENTS_PATH
}

/** A change to the search or a filter starts over on the first page, unless it names one. */
export function patchEventsView(view: EventsView, patch: Partial<EventsView>): EventsView {
  return { ...view, page: DEFAULT_EVENTS_VIEW.page, ...patch }
}

/** A header press: the sorted column flips direction, any other sorts ascending. */
export function sortedBy(view: EventsView, key: EventSortKey): EventsView {
  const dir: SortDirection = view.sort === key && view.dir === 'asc' ? 'desc' : 'asc'
  return patchEventsView(view, { sort: key, dir })
}

/** `aria-sort` for a column header: set on the sorted column only. */
export function columnAriaSort(
  view: EventsView,
  key: EventSortKey,
): 'ascending' | 'descending' | undefined {
  if (view.sort !== key) return undefined
  return view.dir === 'asc' ? 'ascending' : 'descending'
}

/** True when a search or a filter narrows the list (sort and page never do). */
export function hasActiveFilters(view: EventsView): boolean {
  return (
    view.q !== DEFAULT_EVENTS_VIEW.q ||
    view.type !== DEFAULT_EVENTS_VIEW.type ||
    view.tracking !== DEFAULT_EVENTS_VIEW.tracking
  )
}

/** Pages needed for `total` rows; an empty list is still one page. */
export function pageCountFor(total: number): number {
  return Math.max(1, Math.ceil(total / EVENTS_PAGE_SIZE))
}
