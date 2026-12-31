// A series' own events under its entry on the Events page (cybond-specs#57):
// the next few upcoming and the last few past, each a link to its session page
// with its status and check-in, and a "Show more" link per direction. A
// server component: what it lists is the URL (`?open=&openUpcoming=&openPast=`,
// `events-view.ts`), so "Show more" is a plain link and needs no client code.
import * as React from 'react'
import Link from 'next/link'
import { Badge, Button } from '@/lib/ui'
import { startShownIn } from '@/lib/all-day-span'
import { DAY_DID_LABEL, DAY_DIDNT_LABEL, type DayAnswer } from '@/lib/day-check-in'
import { ALL_DAY_LABEL } from '@/lib/session-plan-format'
import { SeriesDays } from '@/components/events/series-days'
import {
  SERIES_EVENTS_MAX,
  SERIES_EVENTS_STEP,
  eventsViewHref,
  type EventsView,
  type SeriesOpen,
} from '@/lib/events-view'
import { TakeOutOfSeriesButton } from './take-out-of-series'
import type {
  SeriesEventItem,
  SeriesEventsData,
  SeriesEventsDirection,
} from '@/server/queries/series-events'

export interface SeriesEventsPanelProps {
  readonly data: SeriesEventsData
  /** The view on screen, its `open` naming this series: "Show more" keeps the rest of it. */
  readonly view: EventsView
  readonly use24h: boolean
  /** The viewer's IANA zone every start is printed in. */
  readonly timeZone: string
  /** A start outside this moment's year, in that zone, prints its own. */
  readonly now: Date
}

type Direction = 'upcoming' | 'past'

const DIRECTION_LABELS: Readonly<Record<Direction, string>> = {
  upcoming: 'Upcoming',
  past: 'Past',
}
const META_CLASS = 'text-muted-foreground text-sm'
const NO_TIME_SET = 'No time set'

const CHECK_IN_LABELS: Readonly<Record<DayAnswer, string>> = {
  did: `Checked in: ${DAY_DID_LABEL}`,
  didnt: `Checked in: ${DAY_DIDNT_LABEL}`,
}
const NO_CHECK_IN = 'No check-in'

// ICU puts a narrow no-break space before AM/PM; the page reads plain ones.
function plainSpaces(text: string): string {
  return text.replace(/\s/g, ' ')
}

function yearIn(date: Date, timeZone: string): string {
  return date.toLocaleDateString('en-US', { year: 'numeric', timeZone })
}

/**
 * "Thu, Mar 5, 1:30 PM", "Sun, Mar 1 · All day" or "No time set", in
 * `timeZone`; with the year ("Sat, Mar 1, 2025") when it is not `now`'s.
 */
function startLabel(event: SeriesEventItem, use24h: boolean, timeZone: string, now: Date): string {
  const { startAt, endAt, allDay } = event
  if (startAt === null) return NO_TIME_SET
  const start = startShownIn(timeZone, { startAt, endAt, allDay })
  const otherYear = yearIn(start, timeZone) !== yearIn(now, timeZone)
  const day = {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: otherYear ? 'numeric' : undefined,
    timeZone,
  } as const
  if (allDay) return `${start.toLocaleDateString('en-US', day)} · ${ALL_DAY_LABEL}`
  return plainSpaces(
    start.toLocaleString('en-US', {
      ...day,
      hour: 'numeric',
      minute: '2-digit',
      hourCycle: use24h ? 'h23' : 'h12',
    }),
  )
}

interface EventLineProps {
  readonly event: SeriesEventItem
  readonly seriesTitle: string
  readonly use24h: boolean
  readonly timeZone: string
  readonly now: Date
}

function EventLine({
  event,
  seriesTitle,
  use24h,
  timeZone,
  now,
}: EventLineProps): React.JSX.Element {
  return (
    <li className="flex flex-wrap items-center gap-x-3">
      <Link
        href={`/sessions/${event.id}`}
        className="focus-visible:ring-ring inline-flex min-h-11 items-center rounded-sm text-sm font-medium underline underline-offset-4 focus-visible:ring-2 focus-visible:outline-none"
      >
        {startLabel(event, use24h, timeZone, now)}
      </Link>
      {/* Every event carries its series' title at first; only one renamed since says its own. */}
      {event.title !== seriesTitle && <span className="text-sm">{event.title}</span>}
      <span className={META_CLASS}>{event.status === 'completed' ? 'Done' : 'Not done'}</span>
      <span className={META_CLASS}>
        {event.checkIn === null ? NO_CHECK_IN : CHECK_IN_LABELS[event.checkIn]}
      </span>
      {event.added && (
        <>
          <Badge variant="outline">Added</Badge>
          <TakeOutOfSeriesButton eventId={event.id} title={event.title} seriesTitle={seriesTitle} />
        </>
      )}
    </li>
  )
}

interface DirectionListProps extends Omit<SeriesEventsPanelProps, 'data'> {
  readonly direction: Direction
  readonly found: SeriesEventsDirection
  readonly open: SeriesOpen
  readonly seriesTitle: string
}

function DirectionList({
  direction,
  found,
  open,
  seriesTitle,
  view,
  use24h,
  timeZone,
  now,
}: DirectionListProps): React.JSX.Element {
  const headingId = React.useId()
  const label = DIRECTION_LABELS[direction]
  const noun = `${label.toLowerCase()} events`
  const asked = open[direction]
  const left = found.count - found.events.length
  const more = Math.min(left, SERIES_EVENTS_STEP, SERIES_EVENTS_MAX - asked)
  const moreHref = eventsViewHref({
    ...view,
    open: { ...open, [direction]: Math.min(SERIES_EVENTS_MAX, asked + SERIES_EVENTS_STEP) },
  })

  return (
    <section aria-labelledby={headingId} className="space-y-1">
      <h4 id={headingId} className="text-sm font-semibold">
        {label}
      </h4>
      {found.count === 0 ? (
        <p className={META_CLASS}>{`No ${noun}.`}</p>
      ) : (
        <ul aria-labelledby={headingId}>
          {found.events.map((event) => (
            <EventLine
              key={event.id}
              event={event}
              seriesTitle={seriesTitle}
              use24h={use24h}
              timeZone={timeZone}
              now={now}
            />
          ))}
        </ul>
      )}
      {more > 0 && (
        <Button asChild variant="outline" className="min-h-11">
          <Link href={moreHref} replace scroll={false}>
            {`Show ${more} more ${noun}`}
          </Link>
        </Button>
      )}
      {more <= 0 && left > 0 && (
        <p className={META_CLASS}>{`Showing ${found.events.length} of ${found.count} ${noun}.`}</p>
      )}
    </section>
  )
}

/** The open series' days, then its upcoming and past events or a line saying it has none. */
export function SeriesEventsPanel({
  data,
  view,
  ...display
}: SeriesEventsPanelProps): React.JSX.Element | null {
  const { open } = view
  if (open === null) return null
  const empty = data.upcoming.count + data.past.count === 0
  return (
    <div className="space-y-3">
      <SeriesDays days={data.days} use24h={display.use24h} />
      {empty ? (
        <p className={META_CLASS}>No events in this series yet.</p>
      ) : (
        (['upcoming', 'past'] as const).map((direction) => (
          <DirectionList
            key={direction}
            direction={direction}
            found={data[direction]}
            open={open}
            seriesTitle={data.title}
            view={view}
            {...display}
          />
        ))
      )}
    </div>
  )
}
