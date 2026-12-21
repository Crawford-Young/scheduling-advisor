'use client'
// The Events list (#802): one scrolling list in three groups — Upcoming,
// Recurring and Past — each under an h2 toggle naming its count. Upcoming and
// Recurring open and close in place, remembered on this device; Past is
// closed by default and its open state is the URL (`?past=1`), so its rows are
// read only on request and a row action's refresh keeps them current.
import * as React from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { CalendarRange, ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button } from '@/lib/ui'
import { EmptyPanel } from '@/components/common/empty-panel'
import { OpenChatButton } from '@/components/chat/open-chat-button'
import {
  DEFAULT_EVENTS_VIEW,
  eventsViewHref,
  hasActiveFilters,
  type EventsView,
} from '@/lib/events-view'
import type { EventGroupsData, EventRowGroup, EventsListRowData } from './event-table-rows'
import { EventCard } from './event-card'

export interface EventsListProps {
  readonly groups: EventGroupsData
  readonly view: EventsView
  readonly use24h: boolean
  readonly shareDetailsByDefault: boolean
  /** The viewer's IANA zone every entry prints its times in. */
  readonly timeZone: string
}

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

interface GroupSectionProps extends Omit<EventsListProps, 'groups' | 'view'> {
  readonly group: GroupKey
  readonly data: EventRowGroup
  readonly open: boolean
  readonly onToggle: () => void
  /** Shown in place of the rows while an opened group's rows are on their way. */
  readonly loading?: boolean
}

function GroupSection({
  group,
  data,
  open,
  onToggle,
  loading = false,
  use24h,
  shareDetailsByDefault,
  timeZone,
}: GroupSectionProps): React.JSX.Element {
  const id = React.useId()
  const headingId = `${id}-heading`
  const regionId = `${id}-rows`
  const toggleId = `${id}-toggle`
  const label = GROUP_LABELS[group]
  return (
    <section aria-labelledby={headingId} className="space-y-2">
      <h2 id={headingId} className="text-sm font-semibold">
        <button
          id={toggleId}
          type="button"
          aria-expanded={open}
          aria-controls={regionId}
          // Spelled out: name computation would otherwise space the parts apart.
          aria-label={`${label}, ${data.count}`}
          onClick={onToggle}
          className="hover:bg-muted focus-visible:ring-ring -mx-2 inline-flex min-h-11 items-center gap-2 rounded-md px-2 focus-visible:ring-2 focus-visible:outline-none"
        >
          <ChevronDown
            className={cn('size-4 transition-transform', !open && '-rotate-90')}
            aria-hidden
          />
          {label}
          <span className="text-muted-foreground font-normal tabular-nums">{data.count}</span>
        </button>
      </h2>
      <div id={regionId} hidden={!open} className="space-y-2">
        {loading ? (
          <p role="status" className="text-muted-foreground text-sm">
            Loading past events…
          </p>
        ) : (
          <ul aria-labelledby={toggleId}>
            {data.rows.map((row) => (
              <EventCard
                key={keyOf(row)}
                row={row}
                use24h={use24h}
                shareDetailsByDefault={shareDetailsByDefault}
                timeZone={timeZone}
              />
            ))}
          </ul>
        )}
        {data.count > data.rows.length && data.rows.length > 0 && (
          <p className="text-muted-foreground text-sm">
            {`Showing ${data.rows.length} of ${data.count}. Search to narrow the list.`}
          </p>
        )}
      </div>
    </section>
  )
}

interface NoResultsProps {
  readonly view: EventsView
}

function NoResults({ view }: NoResultsProps): React.JSX.Element {
  const cleared = {
    ...view,
    q: DEFAULT_EVENTS_VIEW.q,
    type: DEFAULT_EVENTS_VIEW.type,
    tracking: DEFAULT_EVENTS_VIEW.tracking,
  }
  return (
    <EmptyPanel
      icon={CalendarRange}
      title="No events match this search and filters."
      action={
        <Button asChild variant="outline" className="min-h-11">
          <Link href={eventsViewHref(cleared)} replace scroll={false}>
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
}: EventsListProps): React.JSX.Element {
  const router = useRouter()
  const closed: Readonly<Record<LocalGroup, boolean>> = {
    upcoming: useGroupClosed('upcoming'),
    recurring: useGroupClosed('recurring'),
  }
  const [pastOpen, setPastOpen] = React.useOptimistic(view.past)
  const [, startTransition] = React.useTransition()

  if (groups.upcoming.count + groups.recurring.count + groups.past.count === 0) {
    return hasActiveFilters(view) ? (
      <NoResults view={view} />
    ) : (
      <EmptyPanel
        icon={CalendarRange}
        title="No events yet"
        description="Add a habit or ask Cy to plan your week."
        action={<OpenChatButton label="Plan with Cy" />}
      />
    )
  }

  const togglePast = (): void => {
    // From what the toggle shows: a second click before the URL lands undoes the first.
    const next = !pastOpen
    startTransition(() => {
      setPastOpen(next)
      router.replace(eventsViewHref({ ...view, past: next }), { scroll: false })
    })
  }
  const display = { use24h, shareDetailsByDefault, timeZone }

  return (
    <div className="space-y-6">
      {(['upcoming', 'recurring'] as const).map(
        (group) =>
          groups[group].count > 0 && (
            <GroupSection
              key={group}
              group={group}
              data={groups[group]}
              open={!closed[group]}
              onToggle={() => rememberClosed(group, !closed[group])}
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
