// URL state of the Events list (pure, client-safe): search, filters, the sort
// and whether Past is open live in `?q=&type=&tracking=&sort=&past=1`, so a view is a
// link and the server reads exactly what the controls show. Every param is
// user input: each one is validated on its own and falls back to its default,
// so a stray or repeated param never breaks the page.
import { z } from 'zod'

export const EVENTS_PATH = '/events'
/**
 * The most rows one group shows; fixed server-side, so no request can ask for
 * more. Its count still names every match, and a search narrows the rest.
 */
export const EVENTS_GROUP_LIMIT = 200
export const MAX_EVENTS_SEARCH_LENGTH = 100
const PAST_OPEN = '1'

export const EVENT_TYPE_FILTERS = ['all', 'repeating', 'one-off'] as const
export const TRACKING_FILTERS = ['all', 'tracked', 'untracked'] as const
/** `date`: each group in its own date order; `name`: A–Z by title within each group. */
export const EVENT_SORTS = ['date', 'name'] as const

export type EventTypeFilter = (typeof EVENT_TYPE_FILTERS)[number]
export type TrackingFilter = (typeof TRACKING_FILTERS)[number]
export type EventSort = (typeof EVENT_SORTS)[number]

export interface EventsView {
  readonly q: string
  readonly type: EventTypeFilter
  readonly tracking: TrackingFilter
  readonly sort: EventSort
  /** Past is open: only then are its rows read and shown (#802). */
  readonly past: boolean
}

export const DEFAULT_EVENTS_VIEW: EventsView = {
  q: '',
  type: 'all',
  tracking: 'all',
  sort: 'date',
  past: false,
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
  sort: z.enum(EVENT_SORTS).catch(DEFAULT_EVENTS_VIEW.sort),
  past: z
    .literal(PAST_OPEN)
    .transform(() => true)
    .catch(DEFAULT_EVENTS_VIEW.past),
})

/** The view a URL asks for; a missing, repeated or unknown value is that field's default. */
export function parseEventsView(params: EventsSearchParams): EventsView {
  return eventsViewSchema.parse({
    q: params.q,
    type: params.type,
    tracking: params.tracking,
    sort: params.sort,
    past: params.past,
  })
}

/** `/events` plus only the params that differ from the default view. */
export function eventsViewHref(view: EventsView): string {
  const params = new URLSearchParams()
  for (const key of ['q', 'type', 'tracking', 'sort'] as const) {
    if (view[key] !== DEFAULT_EVENTS_VIEW[key]) params.set(key, view[key])
  }
  if (view.past) params.set('past', PAST_OPEN)
  const query = params.toString()
  return query ? `${EVENTS_PATH}?${query}` : EVENTS_PATH
}

/** True when a search or a filter narrows the list (an open Past or a sort never does). */
export function hasActiveFilters(view: EventsView): boolean {
  return (
    view.q !== DEFAULT_EVENTS_VIEW.q ||
    view.type !== DEFAULT_EVENTS_VIEW.type ||
    view.tracking !== DEFAULT_EVENTS_VIEW.tracking
  )
}
