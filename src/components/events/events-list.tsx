'use client'
// The Events list (#802): one scrolling list in three groups — Recurring,
// Upcoming and Past — each under an h2 toggle naming its count, with a row of
// jump chips above them. Recurring and Upcoming open and close in place,
// remembered on this device (keyed by group, so the order never mixes them
// up); Upcoming shows its first rows and a "Show N more" button. Past is
// closed by default and its open state is the URL (`?past=1`), so its rows are
// read only on request and a row action's refresh keeps them current. A
// series opens its own events the same way (`?open=<id>`, cybond-specs#57):
// one at a time, read by the page and handed in as `openSeries`.
import * as React from 'react'
import { flushSync } from 'react-dom'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { CalendarRange, ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button, Skeleton } from '@/lib/ui'
import { EmptyPanel } from '@/components/common/empty-panel'
import { OpenChatButton } from '@/components/chat/open-chat-button'
import {
  DEFAULT_EVENTS_VIEW,
  EVENTS_PATH,
  SERIES_EVENTS_FIRST,
  eventsViewHref,
  hasActiveFilters,
  type EventsView,
} from '@/lib/events-view'
import type { EventGroupsData, EventRowGroup, EventsListRowData } from './event-table-rows'
import { EventCard, type SeriesEventsSlot } from './event-card'
import type { EntryDisplayProps } from './event-row-parts'
import { useCompletedFocus } from './use-completed-focus'
import { latestView, replaceView, useViewLanded } from './sent-view'

export interface EventsListProps {
  readonly groups: EventGroupsData
  readonly view: EventsView
  readonly use24h: boolean
  readonly shareDetailsByDefault: boolean
  /** The viewer's IANA zone every entry prints its times in. */
  readonly timeZone: string
  /** The events of the series the view opens, as the page read them; unset with none read. */
  readonly openSeries?: OpenSeriesPanel
}

export interface OpenSeriesPanel {
  readonly seriesId: string
  readonly panel: React.ReactNode
}

/** What a series entry needs to open its own events, given its id. */
type SeriesEventsFor = (seriesId: string) => SeriesEventsSlot

type GroupKey = keyof EventGroupsData
/** The groups that open and close in place, remembered on this device. */
type LocalGroup = Exclude<GroupKey, 'past'>

/** `<prefix><group>` = 'closed' while that group is collapsed on this device. */
export const EVENT_GROUP_STORAGE_PREFIX = 'events-group-'
const CLOSED = 'closed'

const GROUP_LABELS: Readonly<Record<GroupKey, string>> = {
  upcoming: 'Upcoming',
  recurring: 'Recurring',
  past: 'Past',
}

/** The groups in the order they show (and their jump chips run). */
const GROUP_ORDER: readonly GroupKey[] = ['recurring', 'upcoming', 'past']

/** Upcoming's rows shown before its "Show N more" button. */
export const FIRST_UPCOMING_ROWS = 10

const FOCUSABLE = 'button, [href], input, [tabindex]:not([tabindex="-1"])'

/** The id of a group's section, the target of its jump chip. */
export function sectionId(group: GroupKey): string {
  return `events-${group}`
}

/** The history state key holding where the scroller stood when a chip left the entry. */
const SCROLL_STATE_KEY = 'eventsScroll'

/**
 * Adds a history entry for `hash` on the current URL, first noting in the one
 * left where `scroller` stood, for Back to put it there. Both carry the
 * router's own state, so Back and Forward can restore it, and the router passes
 * such an entry straight to the browser: one it read as a navigation would drop
 * a filter still on its way. An entry without that state is left as it is:
 * writing into it would make Back reload the page.
 */
function pushHash(hash: string, scroller: Element | null): void {
  const { pathname, search, hash: current } = window.location
  if (current === hash) return
  const state = { ...window.history.state }
  delete state[SCROLL_STATE_KEY]
  if (scroller !== null && window.history.state?.__NA) {
    window.history.replaceState({ ...state, [SCROLL_STATE_KEY]: scroller.scrollTop }, '')
  }
  window.history.pushState(state, '', `${pathname}${search}${hash}`)
}

/**
 * Puts `scroller` where a Back or Forward to this page should show it: where a
 * chip left the entry, or else at the group the entry's hash names.
 */
function restoreScroll(state: unknown, scroller: Element): void {
  const { pathname, hash } = window.location
  if (pathname !== EVENTS_PATH) return
  const top = (state as Readonly<Record<string, unknown>> | null)?.[SCROLL_STATE_KEY]
  if (typeof top === 'number') {
    scroller.scrollTop = top
    return
  }
  const group = GROUP_ORDER.find((name) => hash === `#${sectionId(name)}`)
  if (group !== undefined) document.getElementById(sectionId(group))?.scrollIntoView()
}

/** A press the page handles itself: a new tab or window is the browser's to open. */
function isPlainPress({ button, metaKey, ctrlKey, shiftKey, altKey }: React.MouseEvent): boolean {
  return button === 0 && !metaKey && !ctrlKey && !shiftKey && !altKey
}

/** Choices made this page load; they win, since storage may have refused them. */
const memoryClosed = new Map<LocalGroup, boolean>()
const listeners = new Set<() => void>()

function readClosed(group: LocalGroup): boolean {
  const chosen = memoryClosed.get(group)
  if (chosen !== undefined) return chosen
  try {
    return window.localStorage.getItem(`${EVENT_GROUP_STORAGE_PREFIX}${group}`) === CLOSED
  } catch {
    return false
  }
}

// The server render (and the hydration pass) shows every group open.
function readClosedOnServer(): boolean {
  return false
}

function subscribe(onChange: () => void): () => void {
  listeners.add(onChange)
  return () => {
    listeners.delete(onChange)
  }
}

function rememberClosed(group: LocalGroup, closed: boolean): void {
  memoryClosed.set(group, closed)
  try {
    const key = `${EVENT_GROUP_STORAGE_PREFIX}${group}`
    if (closed) window.localStorage.setItem(key, CLOSED)
    else window.localStorage.removeItem(key)
  } catch {
    // Unwritable storage: memoryClosed holds the choice for this page load.
  }
  listeners.forEach((notify) => notify())
}

/** Test seam: forget this page load's choices. */
export function resetEventGroupsForTests(): void {
  memoryClosed.clear()
}

/** Whether `group` is collapsed, read in the first client render (no settle after mount). */
function useGroupClosed(group: LocalGroup): boolean {
  const read = React.useCallback(() => readClosed(group), [group])
  return React.useSyncExternalStore(subscribe, read, readClosedOnServer)
}

function keyOf(row: EventsListRowData): string {
  return `${row.kind}-${row.kind === 'series' ? row.series.id : row.event.id}`
}

/** Placeholder rows shown while Past loads. */
const PAST_SKELETON_ROWS = [1, 2, 3]

interface GroupSectionProps
  extends
    Omit<EventsListProps, 'groups' | 'view' | 'openSeries'>,
    Pick<EntryDisplayProps, 'onCompleteSaved' | 'onDeleted'> {
  readonly group: GroupKey
  readonly data: EventRowGroup
  readonly open: boolean
  readonly onToggle: () => void
  /** Shown in place of the rows while an opened group's rows are on their way. */
  readonly loading?: boolean
  /** Rows shown before a "Show N more" button; every row when unset. */
  readonly firstRows?: number
  readonly seriesEventsFor: SeriesEventsFor
}

function GroupSection({
  group,
  data,
  open,
  onToggle,
  loading = false,
  firstRows,
  seriesEventsFor,
  use24h,
  shareDetailsByDefault,
  timeZone,
  onCompleteSaved,
  onDeleted,
}: GroupSectionProps): React.JSX.Element {
  const id = React.useId()
  const headingId = `${id}-heading`
  const regionId = `${id}-rows`
  const toggleId = `${id}-toggle`
  const label = GROUP_LABELS[group]
  const listRef = React.useRef<HTMLUListElement>(null)
  const [showAll, setShowAll] = React.useState(false)
  const shown = showAll || firstRows === undefined ? data.rows : data.rows.slice(0, firstRows)
  const hidden = data.rows.length - shown.length

  const showRest = (): void => {
    // Rendered at once, so focus can move into the first row revealed, where
    // the button was, instead of dropping to the page.
    flushSync(() => setShowAll(true))
    listRef.current?.children[shown.length]?.querySelector<HTMLElement>(FOCUSABLE)?.focus()
  }

  return (
    // No gap under the heading: its 44px toggle already leaves 12px under the label, the
    // same as an entry's padding, so the first entry (no top padding) sits centred.
    // Focusable from script only: its jump chip moves focus here.
    <section
      id={sectionId(group)}
      aria-labelledby={headingId}
      tabIndex={-1}
      className="bg-card focus-visible:ring-ring scroll-mt-4 rounded-xl border px-4 py-2 shadow focus-visible:ring-2 focus-visible:outline-none"
    >
      <h2 id={headingId} className="text-sm font-semibold">
        <button
          id={toggleId}
          type="button"
          data-group-toggle=""
          aria-expanded={open}
          aria-controls={regionId}
          // Spelled out: name computation would otherwise space the parts apart.
          aria-label={`${label}, ${data.count}`}
          onClick={onToggle}
          className="group hover:bg-border/60 dark:hover:bg-border focus-visible:ring-ring -mx-2 inline-flex min-h-11 items-center gap-2 rounded-md px-2 focus-visible:ring-2 focus-visible:outline-none"
        >
          <ChevronDown
            className={cn('size-4 transition-transform', !open && '-rotate-90')}
            aria-hidden
          />
          {label}
          <span className="text-muted-foreground group-hover:text-foreground font-normal tabular-nums">
            {data.count}
          </span>
        </button>
      </h2>
      <div id={regionId} hidden={!open} className="space-y-2">
        {loading ? (
          <div role="status" className="space-y-2">
            <span className="sr-only">Loading past events…</span>
            {PAST_SKELETON_ROWS.map((row) => (
              <Skeleton key={row} className="bg-border h-14 w-full rounded-lg" />
            ))}
          </div>
        ) : (
          <ul ref={listRef} data-group-rows="" aria-labelledby={toggleId}>
            {shown.map((row) => (
              <EventCard
                key={keyOf(row)}
                row={row}
                seriesEvents={row.kind === 'series' ? seriesEventsFor(row.series.id) : undefined}
                use24h={use24h}
                shareDetailsByDefault={shareDetailsByDefault}
                timeZone={timeZone}
                onCompleteSaved={onCompleteSaved}
                onDeleted={onDeleted}
              />
            ))}
          </ul>
        )}
        {hidden > 0 && (
          <Button variant="outline" className="min-h-11" onClick={showRest}>
            {`Show ${hidden} more`}
          </Button>
        )}
        {/* Over the cap the button's count is not all that is left, so this says so beside it. */}
        {data.count > data.rows.length && data.rows.length > 0 && (
          <p className="text-muted-foreground text-sm">
            {`Showing ${shown.length} of ${data.count}. Search to narrow the list.`}
          </p>
        )}
      </div>
    </section>
  )
}

interface JumpChipsProps {
  readonly groups: EventGroupsData
  readonly view: EventsView
  readonly pastOpen: boolean
  readonly onJump: (group: GroupKey) => void
}

/**
 * A link to each group shown, by name and count; scrolls with the page. The
 * Past chip also opens a closed Past. A plain press is handled here, not by the
 * router or the browser: a router navigation would drop a filter still on its
 * way, and a native fragment jump leaves a history entry Back cannot restore.
 */
function JumpChips({ groups, view, pastOpen, onJump }: JumpChipsProps): React.JSX.Element {
  const hrefOf = (group: GroupKey): string => {
    const hash = `#${sectionId(group)}`
    return group === 'past' && !pastOpen
      ? `${eventsViewHref({ ...view, past: true })}${hash}`
      : hash
  }

  const press = (event: React.MouseEvent, group: GroupKey): void => {
    if (!isPlainPress(event)) return
    event.preventDefault()
    onJump(group)
  }

  return (
    <nav aria-label="Event groups" className="flex flex-wrap gap-2">
      {GROUP_ORDER.filter((group) => groups[group].count > 0).map((group) => (
        <a
          key={group}
          href={hrefOf(group)}
          onClick={(event) => press(event, group)}
          className="border-border hover:bg-muted focus-visible:ring-ring inline-flex min-h-11 items-center gap-1.5 rounded-full border px-3 text-sm focus-visible:ring-2 focus-visible:outline-none"
        >
          {GROUP_LABELS[group]}{' '}
          <span className="text-muted-foreground tabular-nums">{groups[group].count}</span>
        </a>
      ))}
    </nav>
  )
}

const NO_MATCH_ANNOUNCEMENT = 'No events match.'

interface NoResultsProps {
  readonly view: EventsView
}

function NoResults({ view }: NoResultsProps): React.JSX.Element {
  const router = useRouter()
  const unfiltered = {
    q: DEFAULT_EVENTS_VIEW.q,
    type: DEFAULT_EVENTS_VIEW.type,
    tracking: DEFAULT_EVENTS_VIEW.tracking,
  }
  // Sent like every other change, so a sort still on its way is kept.
  const clear = (event: React.MouseEvent): void => {
    if (!isPlainPress(event)) return
    event.preventDefault()
    React.startTransition(() => replaceView(router, { ...latestView(view), ...unfiltered }))
  }
  return (
    <EmptyPanel
      icon={CalendarRange}
      title="No events match this search and filters."
      action={
        <Button asChild variant="outline" className="min-h-11">
          <Link
            href={eventsViewHref({ ...view, ...unfiltered })}
            replace
            scroll={false}
            onClick={clear}
          >
            Clear filters
          </Link>
        </Button>
      }
    />
  )
}

/** Every series and one-off of the user in three groups, or the right empty state. */
export function EventsList({
  groups,
  view,
  use24h,
  shareDetailsByDefault,
  timeZone,
  openSeries,
}: EventsListProps): React.JSX.Element {
  const router = useRouter()
  const closed: Readonly<Record<LocalGroup, boolean>> = {
    upcoming: useGroupClosed('upcoming'),
    recurring: useGroupClosed('recurring'),
  }
  const [pastOpen, setPastOpen] = React.useOptimistic(view.past)
  const [openSeriesId, setOpenSeriesId] = React.useOptimistic(view.open?.seriesId ?? null)
  const [, startTransition] = React.useTransition()
  // Set by the chip that opens Past, until its rows are scrolled to or given up on.
  const scrollToPastRows = React.useRef(false)
  const listRef = React.useRef<HTMLDivElement>(null)

  useViewLanded(view)
  const filters = JSON.stringify([view.q, view.type, view.tracking])
  const { announcement, completeSaved, deleted } = useCompletedFocus(groups, listRef, filters)

  React.useEffect(() => {
    if (!scrollToPastRows.current) return
    // With nothing in Past there are no rows to wait for.
    if (groups.past.count === 0) {
      scrollToPastRows.current = false
      return
    }
    if (groups.past.rows.length === 0) return
    scrollToPastRows.current = false
    document.getElementById(sectionId('past'))?.scrollIntoView()
  }, [groups.past.count, groups.past.rows.length])

  React.useEffect(() => {
    const travelled = (event: PopStateEvent): void => {
      scrollToPastRows.current = false
      // AppShell's <main> is the scroller, so the browser restores nothing itself.
      const scroller = listRef.current?.closest('main')
      if (scroller) restoreScroll(event.state, scroller)
    }
    window.addEventListener('popstate', travelled)
    return () => window.removeEventListener('popstate', travelled)
  }, [])

  const isEmpty = groups.upcoming.count + groups.recurring.count + groups.past.count === 0

  const showPast = (past: boolean, hash?: string): void => {
    startTransition(() => {
      setPastOpen(past)
      replaceView(router, { ...latestView(view), past }, hash)
    })
  }
  // From what the toggle shows: a second click before the URL lands undoes the first.
  const togglePast = (): void => {
    // Closing gives up on the rows a chip asked for.
    if (pastOpen) scrollToPastRows.current = false
    showPast(!pastOpen)
  }
  const jumpTo = (group: GroupKey): void => {
    const hash = `#${sectionId(group)}`
    pushHash(hash, listRef.current?.closest('main') ?? null)
    // Another group chosen gives up on the Past rows a chip asked for.
    if (group !== 'past') scrollToPastRows.current = false
    if (group === 'past' && !pastOpen) {
      scrollToPastRows.current = true
      showPast(true, hash)
    }
    const section = document.getElementById(sectionId(group))
    // Focus first and without its own scroll, so the next Tab starts in the group.
    section?.focus({ preventScroll: true })
    section?.scrollIntoView()
  }
  // From what the toggle shows, as Past's does; another series starts from its first events.
  const toggleSeries = (seriesId: string): void => {
    const next = openSeriesId === seriesId ? null : seriesId
    startTransition(() => {
      setOpenSeriesId(next)
      const open =
        next === null
          ? null
          : { seriesId: next, upcoming: SERIES_EVENTS_FIRST, past: SERIES_EVENTS_FIRST }
      replaceView(router, { ...latestView(view), open })
    })
  }
  const seriesEventsFor: SeriesEventsFor = (seriesId) => ({
    open: openSeriesId === seriesId,
    panel: openSeries?.seriesId === seriesId ? openSeries.panel : null,
    onToggle: () => toggleSeries(seriesId),
  })
  const display = {
    use24h,
    shareDetailsByDefault,
    timeZone,
    seriesEventsFor,
    onCompleteSaved: completeSaved,
    onDeleted: deleted,
  }

  // One root for both states, so the live region outlives the last row's delete.
  return (
    <div ref={listRef} className={cn(!isEmpty && 'space-y-6')}>
      {/* The page's one live line, mounted in both states. */}
      <p role="status" data-no-match-announcer="" className="sr-only">
        {announcement}
        {isEmpty && hasActiveFilters(view) && (
          // A new node for each search, so a second empty one is read out too.
          <span key={filters}>{NO_MATCH_ANNOUNCEMENT}</span>
        )}
      </p>
      {isEmpty && (
        // Focusable from script only: where focus goes when a delete empties the list.
        <div data-events-empty="" tabIndex={-1} className="outline-none">
          {hasActiveFilters(view) ? (
            <NoResults view={view} />
          ) : (
            <EmptyPanel
              icon={CalendarRange}
              title="No events yet"
              description="Add a habit or ask Cy to plan your week."
              action={<OpenChatButton label="Plan with Cy" />}
            />
          )}
        </div>
      )}
      {!isEmpty && <JumpChips groups={groups} view={view} pastOpen={pastOpen} onJump={jumpTo} />}
      {(['recurring', 'upcoming'] as const).map(
        (group) =>
          groups[group].count > 0 && (
            <GroupSection
              key={group}
              group={group}
              data={groups[group]}
              open={!closed[group]}
              onToggle={() => rememberClosed(group, !closed[group])}
              firstRows={group === 'upcoming' ? FIRST_UPCOMING_ROWS : undefined}
              {...display}
            />
          ),
      )}
      {groups.past.count > 0 && (
        <GroupSection
          group="past"
          data={groups.past}
          open={pastOpen}
          onToggle={togglePast}
          loading={pastOpen && groups.past.rows.length === 0}
          {...display}
        />
      )}
    </div>
  )
}
