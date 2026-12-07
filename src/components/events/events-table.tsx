// The Events table: a server component (sort headers and the pager are plain
// links into the URL state), with one client row per entry for its switch and
// actions. A wide table scrolls inside the library Table's own box, never the
// page, so a 375px phone gets no page-level horizontal overflow.
import * as React from 'react'
import Link from 'next/link'
import { ArrowDown, ArrowUp, CalendarRange, ChevronLeft, ChevronRight } from 'lucide-react'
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

const SORT_PHRASES: Readonly<Record<EventSortKey, Readonly<Record<EventsView['dir'], string>>>> = {
  title: { asc: 'title, A to Z', desc: 'title, Z to A' },
  type: { asc: 'type, habits first', desc: 'type, one-offs first' },
  when: { asc: 'next date, soonest first', desc: 'next date, latest first' },
}

interface SortHeadProps {
  readonly view: EventsView
  readonly sortKey: EventSortKey
  readonly label: string
}

function SortHead({ view, sortKey, label }: SortHeadProps): React.JSX.Element {
  const ariaSort = columnAriaSort(view, sortKey)
  const Arrow = ariaSort === 'descending' ? ArrowDown : ArrowUp
  return (
    <TableHead aria-sort={ariaSort} className={HEAD_CLASS}>
      <Link
        href={eventsViewHref(sortedBy(view, sortKey))}
        replace
        scroll={false}
        className="hover:text-foreground focus-visible:ring-ring -mx-2 inline-flex min-h-11 items-center gap-1 rounded-md px-2 focus-visible:ring-2 focus-visible:outline-none"
      >
        {label}
        {ariaSort !== undefined && <Arrow className="size-4" aria-hidden />}
      </Link>
    </TableHead>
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
    <nav aria-label="Pages" className="flex items-center justify-between gap-2">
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
      <p className="text-muted-foreground text-sm tabular-nums">{`Page ${page} of ${pageCount}`}</p>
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

  return (
    <div className="space-y-4">
      <Table>
        <TableCaption className="sr-only">
          {`Your events: ${total}, sorted by ${SORT_PHRASES[view.sort][view.dir]}. Page ${page} of ${pageCount}.`}
        </TableCaption>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <SortHead view={view} sortKey="title" label="Title" />
            <SortHead view={view} sortKey="type" label="Type" />
            <SortHead view={view} sortKey="when" label="When" />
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
              key={`${row.kind}-${row.kind === 'series' ? row.series.id : row.event.id}`}
              row={row}
              use24h={use24h}
              shareDetailsByDefault={shareDetailsByDefault}
            />
          ))}
        </TableBody>
      </Table>
      {pageCount > 1 && <Pager view={view} page={page} pageCount={pageCount} />}
    </div>
  )
}
