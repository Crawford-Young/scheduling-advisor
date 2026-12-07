// The Events table: a server component (sort headers and the pager are plain
// links into the URL state), with one client row per entry for its switch and
// actions. From `sm` up it is a real table, whose wide rows scroll inside the
// library Table's own box; below `sm` the same rows render as stacked cards
// under a row of sort links, so a phone sees every entry's info and controls
// without sideways scrolling.
import * as React from 'react'
import Link from 'next/link'
import { ArrowDown, ArrowUp, CalendarRange, ChevronLeft, ChevronRight } from 'lucide-react'
import { cn } from '@/lib/utils'
import { Button, Table, TableBody, TableCaption, TableHead, TableHeader, TableRow } from '@/lib/ui'
import { EmptyPanel } from '@/components/common/empty-panel'
import { OpenChatButton } from '@/components/chat/open-chat-button'
import {
  DEFAULT_EVENTS_VIEW,
  columnAriaSort,
  eventsViewHref,
  hasActiveFilters,
  patchEventsView,
  sortedBy,
  type EventSortKey,
  type EventsView,
} from '@/lib/events-view'
import type { EventsTableRowData } from './event-table-rows'
import { EventTableRow } from './event-table-row'
import { EventCard } from './event-card'

export interface EventsTableProps {
  readonly rows: readonly EventsTableRowData[]
  readonly view: EventsView
  /** Rows matching the search and filters, across every page. */
  readonly total: number
  /** The page shown (already clamped to the last). */
  readonly page: number
  readonly pageCount: number
  readonly use24h: boolean
  readonly shareDetailsByDefault: boolean
}

const HEAD_CLASS = 'h-11 px-4'

const SORT_SUBJECTS: Readonly<Record<EventSortKey, string>> = {
  title: 'title',
  type: 'type',
  when: 'next date',
}

const SORT_DIRECTIONS: Readonly<Record<EventSortKey, Readonly<Record<EventsView['dir'], string>>>> =
  {
    title: { asc: 'A to Z', desc: 'Z to A' },
    type: { asc: 'habits first', desc: 'one-offs first' },
    when: { asc: 'soonest first', desc: 'latest first' },
  }

const SORT_COLUMNS: readonly { readonly key: EventSortKey; readonly label: string }[] = [
  { key: 'title', label: 'Title' },
  { key: 'type', label: 'Type' },
  { key: 'when', label: 'When' },
]

const SORT_LINK_CLASS =
  'hover:text-foreground focus-visible:ring-ring inline-flex min-h-11 items-center gap-1 rounded-md px-2 focus-visible:ring-2 focus-visible:outline-none'

/** The table's caption and the phone list's name: count, sort and page. */
function listName(view: EventsView, total: number, page: number, pageCount: number): string {
  const sort = `${SORT_SUBJECTS[view.sort]}, ${SORT_DIRECTIONS[view.sort][view.dir]}`
  return `Your events: ${total}, sorted by ${sort}. Page ${page} of ${pageCount}.`
}

interface SortLinkProps {
  readonly view: EventsView
  readonly sortKey: EventSortKey
  readonly label: string
  /**
   * Name the direction and mark the link in use (`aria-current`): for the
   * phone's sort row, which has no column header to carry `aria-sort`.
   */
  readonly standalone?: boolean
  readonly className?: string
}

/** A link that sorts by its key (or flips it when already sorted), with the direction's arrow. */
function SortLink({
  view,
  sortKey,
  label,
  standalone = false,
  className,
}: SortLinkProps): React.JSX.Element {
  const ariaSort = columnAriaSort(view, sortKey)
  const Arrow = ariaSort === 'descending' ? ArrowDown : ArrowUp
  const current = standalone && ariaSort !== undefined
  return (
    <Link
      href={eventsViewHref(sortedBy(view, sortKey))}
      replace
      scroll={false}
      aria-current={current ? 'true' : undefined}
      // The visible label starts the name, so speech input still finds it.
      aria-label={current ? `${label}, ${SORT_DIRECTIONS[sortKey][view.dir]}` : undefined}
      className={cn(SORT_LINK_CLASS, className)}
    >
      {label}
      {ariaSort !== undefined && <Arrow className="size-4" aria-hidden />}
    </Link>
  )
}

interface SortHeadProps {
  readonly view: EventsView
  readonly sortKey: EventSortKey
  readonly label: string
}

function SortHead({ view, sortKey, label }: SortHeadProps): React.JSX.Element {
  return (
    <TableHead aria-sort={columnAriaSort(view, sortKey)} className={HEAD_CLASS}>
      <SortLink view={view} sortKey={sortKey} label={label} className="-mx-2" />
    </TableHead>
  )
}

interface PhoneSortProps {
  readonly view: EventsView
}

/** The phone's stand-in for the sort headers: the same links in one row. */
function PhoneSort({ view }: PhoneSortProps): React.JSX.Element {
  return (
    <nav aria-label="Sort" className="flex flex-wrap items-center gap-1 sm:hidden">
      <span className="text-muted-foreground mr-1 text-sm">Sort by</span>
      {SORT_COLUMNS.map(({ key, label }) => (
        <SortLink
          key={key}
          view={view}
          sortKey={key}
          label={label}
          standalone
          className={cn(
            'text-sm',
            view.sort === key ? 'bg-muted text-foreground font-medium' : 'text-muted-foreground',
          )}
        />
      ))}
    </nav>
  )
}

interface PagerProps {
  readonly view: EventsView
  readonly page: number
  readonly pageCount: number
}

function Pager({ view, page, pageCount }: PagerProps): React.JSX.Element {
  const linkTo = (target: number): string => eventsViewHref({ ...view, page: target })
  return (
    // Below `sm` the count takes its own line above the links: a middle page's
    // three parts outgrow a 320px phone.
    <nav aria-label="Pages" className="flex flex-wrap items-center justify-between gap-2">
      {page > 1 ? (
        <Button asChild variant="outline" className="min-h-11">
          <Link href={linkTo(page - 1)} aria-label="Previous page">
            <ChevronLeft className="size-4" aria-hidden />
            Previous
          </Link>
        </Button>
      ) : (
        <span />
      )}
      <p className="text-muted-foreground text-sm tabular-nums max-sm:order-first max-sm:w-full max-sm:text-center">{`Page ${page} of ${pageCount}`}</p>
      {page < pageCount ? (
        <Button asChild variant="outline" className="min-h-11">
          <Link href={linkTo(page + 1)} aria-label="Next page">
            Next
            <ChevronRight className="size-4" aria-hidden />
          </Link>
        </Button>
      ) : (
        <span />
      )}
    </nav>
  )
}

interface NoResultsProps {
  readonly view: EventsView
}

function NoResults({ view }: NoResultsProps): React.JSX.Element {
  const cleared = patchEventsView(view, {
    q: DEFAULT_EVENTS_VIEW.q,
    type: DEFAULT_EVENTS_VIEW.type,
    tracking: DEFAULT_EVENTS_VIEW.tracking,
  })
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

/** Every series and one-off of the user, one page at a time, or the right empty state. */
export function EventsTable({
  rows,
  view,
  total,
  page,
  pageCount,
  use24h,
  shareDetailsByDefault,
}: EventsTableProps): React.JSX.Element {
  if (rows.length === 0) {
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

  const name = listName(view, total, page, pageCount)
  const keyOf = (row: EventsTableRowData): string =>
    `${row.kind}-${row.kind === 'series' ? row.series.id : row.event.id}`

  return (
    <div className="space-y-4">
      <PhoneSort view={view} />
      <ul aria-label={name} className="sm:hidden">
        {rows.map((row) => (
          <EventCard
            key={keyOf(row)}
            row={row}
            use24h={use24h}
            shareDetailsByDefault={shareDetailsByDefault}
          />
        ))}
      </ul>
      <div className="hidden sm:block">
        <Table>
          <TableCaption className="sr-only">{name}</TableCaption>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              {SORT_COLUMNS.map(({ key, label }) => (
                <SortHead key={key} view={view} sortKey={key} label={label} />
              ))}
              <TableHead className={HEAD_CLASS}>Progress</TableHead>
              <TableHead className={HEAD_CLASS}>Track</TableHead>
              <TableHead className={HEAD_CLASS}>
                <span className="sr-only">Actions</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((row) => (
              <EventTableRow
                key={keyOf(row)}
                row={row}
                use24h={use24h}
                shareDetailsByDefault={shareDetailsByDefault}
              />
            ))}
          </TableBody>
        </Table>
      </div>
      {pageCount > 1 && <Pager view={view} page={page} pageCount={pageCount} />}
    </div>
  )
}
