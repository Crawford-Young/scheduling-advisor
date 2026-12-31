// URL state of the Events list (pure, client-safe): search, filters, the sort,
// whether Past is open and the series whose events are listed live in
// `?q=&type=&tracking=&sort=&past=1&open=&openUpcoming=&openPast=`, so a view is a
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

/** A series' events listed in each direction (upcoming, past) when it is first opened. */
export const SERIES_EVENTS_FIRST = 5
/** How many more one "Show more" lists. */
export const SERIES_EVENTS_STEP = 20
/** The most events one direction lists, whatever the URL asks: the read never grows past it. */
export const SERIES_EVENTS_MAX = 200
// More digits than the max has: anything longer is not a count this page offers.
const MAX_COUNT_DIGITS = 4

/** The one choice of what is listed; `past` lists the Past group alone (cybond-specs#89). */
export const EVENT_TYPE_FILTERS = ['all', 'repeating', 'one-off', 'past'] as const
export const TRACKING_FILTERS = ['all', 'tracked', 'untracked'] as const
/** `date`: each group in its own date order; `name`: A–Z by title within each group. */
export const EVENT_SORTS = ['date', 'name'] as const

export type EventTypeFilter = (typeof EVENT_TYPE_FILTERS)[number]
export type TrackingFilter = (typeof TRACKING_FILTERS)[number]
export type EventSort = (typeof EVENT_SORTS)[number]

/** The series whose events are listed under its entry, and how many in each direction. */
export interface SeriesOpen {
  readonly seriesId: string
  /** Upcoming events listed, `SERIES_EVENTS_FIRST` to `SERIES_EVENTS_MAX`. */
  readonly upcoming: number
  /** Past events listed, `SERIES_EVENTS_FIRST` to `SERIES_EVENTS_MAX`. */
  readonly past: number
}

export interface EventsView {
  readonly q: string
  readonly type: EventTypeFilter
  readonly tracking: TrackingFilter
  readonly sort: EventSort
  /** Past is open: only then are its rows read and shown (#802). */
  readonly past: boolean
  /**
   * The series listing its events (cybond-specs#57). A uuid only: the page
   * shows them when the signed-in user owns that series, and nothing otherwise.
   */
  readonly open: SeriesOpen | null
}

export const DEFAULT_EVENTS_VIEW: EventsView = {
  q: '',
  type: 'all',
  tracking: 'all',
  sort: 'date',
  past: false,
  open: null,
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

const openSeriesSchema = z.uuid()
const shownCountSchema = z
  .string()
  .regex(new RegExp(`^\\d{1,${MAX_COUNT_DIGITS}}$`))
  .transform((digits) => Math.min(SERIES_EVENTS_MAX, Math.max(SERIES_EVENTS_FIRST, Number(digits))))
  .catch(SERIES_EVENTS_FIRST)

function parseSeriesOpen(params: EventsSearchParams): SeriesOpen | null {
  const seriesId = openSeriesSchema.safeParse(params.open)
  if (!seriesId.success) return null
  return {
    // Postgres returns a uuid in lowercase; the list matches on that.
    seriesId: seriesId.data.toLowerCase(),
    upcoming: shownCountSchema.parse(params.openUpcoming),
    past: shownCountSchema.parse(params.openPast),
  }
}

/** The view a URL asks for; a missing, repeated or unknown value is that field's default. */
export function parseEventsView(params: EventsSearchParams): EventsView {
  return {
    ...eventsViewSchema.parse({
      q: params.q,
      type: params.type,
      tracking: params.tracking,
      sort: params.sort,
      past: params.past,
    }),
    open: parseSeriesOpen(params),
  }
}

/** `/events` plus only the params that differ from the default view. */
export function eventsViewHref(view: EventsView): string {
  const params = new URLSearchParams()
  for (const key of ['q', 'type', 'tracking', 'sort'] as const) {
    if (view[key] !== DEFAULT_EVENTS_VIEW[key]) params.set(key, view[key])
  }
  if (view.past) params.set('past', PAST_OPEN)
  if (view.open !== null) {
    params.set('open', view.open.seriesId)
    if (view.open.upcoming !== SERIES_EVENTS_FIRST) {
      params.set('openUpcoming', String(view.open.upcoming))
    }
    if (view.open.past !== SERIES_EVENTS_FIRST) params.set('openPast', String(view.open.past))
  }
  const query = params.toString()
  return query ? `${EVENTS_PATH}?${query}` : EVENTS_PATH
}

/** Whether Past is open: asked for by `past=1`, or the only group chosen. */
export function showsPast(view: EventsView): boolean {
  return view.past || view.type === 'past'
}

/** True when a search or a filter narrows the list (an open Past, series or a sort never does). */
export function hasActiveFilters(view: EventsView): boolean {
  return (
    view.q !== DEFAULT_EVENTS_VIEW.q ||
    view.type !== DEFAULT_EVENTS_VIEW.type ||
    view.tracking !== DEFAULT_EVENTS_VIEW.tracking
  )
}

/** What was just made, as far as the list's controls care. */
export interface NewEntry {
  readonly title: string
  readonly repeats: boolean
  readonly tracked: boolean
  /** A one-off that has already ended: it is listed under Past. */
  readonly over: boolean
}

/** Whether the list, as `view` shows it, leaves `entry` out or folded away in Past. */
export function viewHides(view: EventsView, entry: NewEntry): boolean {
  if (!entry.title.toLowerCase().includes(view.q.toLowerCase())) return true
  if (view.tracking !== 'all' && (view.tracking === 'tracked') !== entry.tracked) return true
  if (view.type === 'repeating') return !entry.repeats
  if (view.type === 'one-off' && entry.repeats) return true
  if (view.type === 'past') return !entry.over
  return entry.over && !view.past
}
