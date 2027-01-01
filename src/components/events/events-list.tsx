'use client'
// The Events list (#802): one scrolling list in three groups — Recurring,
// Upcoming and Past — each under an h2 toggle naming its count. Which of them
// show is the Type choice of the filter row (cybond-specs#89). Recurring and
// Upcoming open and close in place, remembered on this device (keyed by group,
// so the order never mixes them up); Upcoming shows its first rows and a "Show
// N more" button. Past is closed by default and its open state is the URL
// (`?past=1`), so its rows are read only on request and a row action's refresh
// keeps them current. Chosen alone (`?type=past`) it starts open and folds in
// place. A series opens its own events the same way (`?open=<id>`,
// cybond-specs#57): one at a time, read by the page and handed in as
// `openSeries`.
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
import { rowShown, useWantedRow } from './show-row'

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

const GROUPS: readonly GroupKey[] = ['recurring', 'upcoming', 'past']

/** Upcoming's rows shown before its "Show N more" button. */
export const FIRST_UPCOMING_ROWS = 10

const FOCUSABLE = 'button, [href], input, [tabindex]:not([tabindex="-1"])'

/** The id of a group's section: an `#events-<group>` address lands on it. */
export function sectionId(group: GroupKey): string {
  return `events-${group}`
}

/**
 * Takes an old `#events-<group>` address to its group. The browser jumps there
 * itself, but gives up when the list streams in after the page has loaded; one
 * that already moved (AppShell's `<main>` is the scroller) is left alone.
 */
function landOnGroup(list: HTMLElement | null): void {
  const group = GROUPS.find((name) => window.location.hash === `#${sectionId(name)}`)
  if (group === undefined || (list?.closest('main')?.scrollTop ?? 0) > 0) return
  document.getElementById(sectionId(group))?.scrollIntoView()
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
  /** The key of a row to bring on screen, when it is one of this group's. */
  readonly wanted?: string
  readonly seriesEventsFor: SeriesEventsFor
}

function GroupSection({
  group,
  data,
  open,
  onToggle,
  loading = false,
  firstRows,
  wanted,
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
  const wantedAt = data.rows.findIndex((row) => keyOf(row) === wanted)
  // A wanted row behind the button opens the rest.
  if (!showAll && firstRows !== undefined && wantedAt >= firstRows) setShowAll(true)
  const shown = showAll || firstRows === undefined ? data.rows : data.rows.slice(0, firstRows)
  const hidden = data.rows.length - shown.length

  const inView = open && wantedAt >= 0 && wantedAt < shown.length
  React.useEffect(() => {
    if (!inView) return
    const entry = listRef.current!.children[wantedAt]!
    entry.querySelector<HTMLElement>(FOCUSABLE)?.focus({ preventScroll: true })
    entry.scrollIntoView({ block: 'center' })
    rowShown()
  }, [inView, wantedAt])

  const showRest = (): void => {
    // Rendered at once, so focus can move into the first row revealed, where
    // the button was, instead of dropping to the page.
    flushSync(() => setShowAll(true))
    listRef.current?.children[shown.length]?.querySelector<HTMLElement>(FOCUSABLE)?.focus()
  }

  return (
    // No gap under the heading: its 44px toggle already leaves 12px under the label, the
    // same as an entry's padding, so the first entry (no top padding) sits centred.
    // Focusable from script only: where "Add to series" leaves focus without its button.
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
  const pastAlone = view.type === 'past'
  const [pastInUrl, setPastInUrl] = React.useOptimistic(view.past)
  // Past chosen alone folds here only; choosing it again starts it open.
  const [aloneFolded, setAloneFolded] = React.useState(false)
  if (!pastAlone && aloneFolded) setAloneFolded(false)
  const pastOpen = pastAlone ? !aloneFolded : pastInUrl
  const [openSeriesId, setOpenSeriesId] = React.useOptimistic(view.open?.seriesId ?? null)
  const [, startTransition] = React.useTransition()
  const listRef = React.useRef<HTMLDivElement>(null)

  useViewLanded(view)
  React.useEffect(() => landOnGroup(listRef.current), [])
  const filters = JSON.stringify([view.q, view.type, view.tracking])
  // "Show it": once the view is its search, the row's group opens for that search
  // alone. What this device remembers about the group is left as it is.
  const wantedRow = useWantedRow()
  const searched = view.q === wantedRow?.q && view.type === 'all' && view.tracking === 'all'
  const wanted = searched ? wantedRow.key : undefined
  const [opened, setOpened] = React.useState<{ group: LocalGroup; filters: string } | null>(null)
  const holds = (['recurring', 'upcoming'] as const).find((group) =>
    groups[group].rows.some((row) => keyOf(row) === wanted),
  )
  if (holds && closed[holds] && (opened?.group !== holds || opened.filters !== filters)) {
    setOpened({ group: holds, filters })
  }
  const isOpen = (group: LocalGroup): boolean =>
    !closed[group] || (opened?.group === group && opened.filters === filters)
  // A row still on its way when the list is left is not looked for again.
  React.useEffect(() => rowShown, [])
  const { announcement, completeSaved, deleted } = useCompletedFocus(groups, listRef, filters)

  // Past alone lists no running series, though they were read for "Merge series".
  const running = (['recurring', 'upcoming'] as const).filter(
    (group) => !pastAlone && groups[group].count > 0,
  )
  const isEmpty = running.length === 0 && groups.past.count === 0

  // From what the toggle shows: a second click before the URL lands undoes the first.
  const togglePast = (): void => {
    if (pastAlone) {
      setAloneFolded(pastOpen)
      return
    }
    startTransition(() => {
      setPastInUrl(!pastOpen)
      replaceView(router, { ...latestView(view), past: !pastOpen })
    })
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
              description="Add an event or ask Cy to plan your week."
              action={<OpenChatButton label="Plan with Cy" />}
            />
          )}
        </div>
      )}
      {running.map((group) => (
        <GroupSection
          key={group}
          group={group}
          data={groups[group]}
          open={isOpen(group)}
          onToggle={() => {
            rememberClosed(group, isOpen(group))
            setOpened(null)
          }}
          wanted={wanted}
          firstRows={group === 'upcoming' ? FIRST_UPCOMING_ROWS : undefined}
          {...display}
        />
      ))}
      {groups.past.count > 0 && (
        <GroupSection
          group="past"
          data={groups.past}
          open={pastOpen}
          onToggle={togglePast}
          loading={pastOpen && groups.past.rows.length === 0}
          wanted={wanted}
          {...display}
        />
      )}
    </div>
  )
}
