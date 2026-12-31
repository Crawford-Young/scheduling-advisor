'use client'
import * as React from 'react'
import { useRouter } from 'next/navigation'
import { CalendarX2 } from 'lucide-react'
import { EmptyPanel } from '@/components/common/empty-panel'
import { type CalendarEvent } from '@/lib/ui'
import { ClientWeekCalendar } from '@/components/calendar/client-week-calendar'
import type { ProfileWeekEvent, SharedDetailBlock } from '@/server/queries/profile'
import { useIsClient } from '@/hooks/use-is-client'
import { browserTimeZone, profileHourWindow } from '@/lib/profile-hour-window'
import { SharedDetailsView } from './shared-details-view'

const BUSY_TITLE = 'Busy'
const DAYS_PER_WEEK = 7
const MS_PER_DAY = 86_400_000
/** The library's day headers, Sunday first: the only pressable-state buttons it draws up front. */
const DAY_HEADERS = 'button[aria-pressed]'

interface ProfileWeekViewProps {
  readonly events: readonly ProfileWeekEvent[]
  readonly weekStart: string
  /** The `tz` cookie zone (the page's `getViewerTimeZone()`): the hour window for the server skeleton. */
  readonly timeZone: string
  /** The viewer's own 24-hour time preference. */
  readonly use24h?: boolean
}

// Never spread from `ProfileWeekEvent` — field-by-field mirrors the
// server-side sanitization discipline in `src/server/queries/profile.ts`.
function toLibraryEvent(event: ProfileWeekEvent): CalendarEvent {
  if (event.kind === 'busy') {
    return {
      id: event.id,
      title: BUSY_TITLE,
      start: event.startAt.toISOString(),
      end: event.endAt.toISOString(),
      color: 'default',
      completable: false,
    }
  }
  const color = event.color ? (event.color as CalendarEvent['color']) : 'default'
  return {
    id: event.id,
    title: event.title,
    start: event.startAt.toISOString(),
    end: event.endAt.toISOString(),
    color,
    allDay: event.allDay,
    location: event.location ?? undefined,
    description: event.description ?? undefined,
    completed: event.completed,
    completable: false,
  }
}

/** Today's column in the week that starts on `weekStart`, by the browser's date; -1 in any other. */
function todayColumn(weekStart: string): number {
  const [year, month, day] = weekStart.split('-').map(Number)
  const now = new Date()
  const today = Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())
  const column = (today - Date.UTC(year!, month! - 1, day)) / MS_PER_DAY
  return column < DAYS_PER_WEEK ? Math.max(column, -1) : -1
}

/**
 * Where the week sits sideways on a screen too narrow for it: when the week
 * shown holds today and today is cut off, today goes to the middle, at once and
 * before paint. Only the scroller moves, never the page or the focus. It runs
 * when a week opens, not on a refresh of the same one, and no more once the
 * person has scrolled the week themselves.
 */
function useTodayInView(
  weekStart: string,
  isDrawn: boolean,
): Pick<React.ComponentPropsWithRef<'div'>, 'ref' | 'onScroll'> {
  const ref = React.useRef<HTMLDivElement>(null)
  const placedAt = React.useRef(0)
  const movedByHand = React.useRef(false)

  React.useLayoutEffect(() => {
    if (!isDrawn || movedByHand.current) return
    const scroller = ref.current!
    const today = scroller.querySelectorAll(DAY_HEADERS)[todayColumn(weekStart)]
    if (today === undefined) return
    const view = scroller.getBoundingClientRect()
    const column = today.getBoundingClientRect()
    if (column.left >= view.left && column.right <= view.right) return
    scroller.scrollLeft += (column.left + column.right - view.left - view.right) / 2
    // Read back: the browser stops at the end of the week.
    placedAt.current = scroller.scrollLeft
  }, [weekStart, isDrawn])

  return {
    ref,
    onScroll: (e) => {
      if (e.currentTarget.scrollLeft !== placedAt.current) movedByHand.current = true
    },
  }
}

/**
 * Genuinely read-only week view for `/u/[username]`: it wires ONLY
 * `onWeekChange` — no `onEvent*` mutation handlers — so the lib's chip
 * affordances (edit/delete/complete/lock) render nothing per the
 * `@crawfordyoung/ui` >=0.29.1 zero-handler gating (V1 of this wave).
 */
export function ProfileWeekView({
  events,
  weekStart,
  timeZone,
  use24h = false,
}: ProfileWeekViewProps): React.JSX.Element {
  const router = useRouter()
  // Weeks the library reported through onWeekChange whose prop has not arrived yet. A weekStart
  // prop that is one of them is the library's own nav coming back: it already shows that week,
  // so no remount (a remount drops focus from the arrows and flashes an older week on a fast
  // double click). Any other change (the tz-cookie refresh, back/forward) bumps the key.
  const [reportedWeeks, setReportedWeeks] = React.useState<readonly string[]>([])
  const [remountKey, setRemountKey] = React.useState(0)
  const [seenWeekStart, setSeenWeekStart] = React.useState(weekStart)
  if (weekStart !== seenWeekStart) {
    setSeenWeekStart(weekStart)
    const reportedAt = reportedWeeks.indexOf(weekStart)
    if (reportedAt >= 0) {
      setReportedWeeks(reportedWeeks.slice(reportedAt + 1))
    } else {
      setReportedWeeks([])
      setRemountKey(remountKey + 1)
    }
  }
  // The rows the week uses (8am-6pm, widened to fit), not 24 empty-night-first
  // rows that put the first event below the fold. The skeleton (server and
  // hydration) uses the cookie zone; once mounted the calendar draws chips in
  // the BROWSER zone, so the window switches to it — a cookie zone that differs
  // (or the UTC fallback) would otherwise clip an evening event.
  const isClient = useIsClient()
  const todayInView = useTodayInView(weekStart, isClient)
  const windowZone = isClient ? browserTimeZone() : timeZone
  const { hourStart, hourCount } = React.useMemo(
    () => profileHourWindow(events, windowZone),
    [events, windowZone],
  )
  // Event id → the blocks the owner shared (cybond-specs#8), from the
  // server-built shape: hidden blocks never reached this component. A busy
  // event has none. resyncToken interaction: none — the popover reads this
  // map, built from the `events` PROP keyed by event id, not the library's
  // `localEvents`, so fresh props bring fresh blocks with no bump of
  // `resyncToken` below.
  const sharedBlocks = React.useMemo(() => {
    const byId = new Map<string, readonly SharedDetailBlock[]>()
    for (const event of events) {
      if (event.kind === 'public' && event.details.length > 0) byId.set(event.id, event.details)
    }
    return byId
  }, [events])

  return (
    <div data-testid="profile-week-calendar" className="relative isolate">
      {/* Neutral on purpose: `events` holds only what this viewer may see, so
          it says nothing about what else might be on the week. First in the
          DOM so a screen reader reaches it before the empty grid; laid over
          the grid a third of the way down this wrapper (no pixel offset that
          assumes the library header's height), outside the scroller so it
          stays centred on a phone. z-10 lifts it over the grid, whose own
          layers the isolated scroller contains; this wrapper is isolated too,
          so the lift stops here. pointer-events-none leaves the grid usable. */}
      {events.length === 0 && (
        <div className="pointer-events-none absolute inset-x-0 top-1/6 z-10 flex justify-center px-4">
          <EmptyPanel
            testId="profile-week-empty"
            icon={CalendarX2}
            title="Nothing shared this week"
            description="Use the arrows above to see another week."
            className="bg-card border-border rounded-xl border py-6 shadow"
          />
        </div>
      )}
      {/* A 640px floor: scroll sideways on phones rather than squeezing seven
          day columns (the calendar page shows three days there instead). It opens
          on today (`useTodayInView`). */}
      <div data-testid="profile-week-scroller" className="isolate overflow-x-auto" {...todayInView}>
        <div className="min-w-[640px]">
          {/* ClientWeekCalendar (issue #98): server-rendered as a skeleton, the
          calendar mounted once on the client — not remounted by its own week
          navigation, so resyncToken below stays the re-seed path there. */}
          <ClientWeekCalendar
            // The library reads defaultWeekStart once. When ViewerTimeZoneSync sets the tz
            // cookie and refreshes, or the browser goes back/forward, the page's week can change
            // under the mounted grid (week A's header with week B's events); the key bumps then,
            // never for a week the library itself reported (no skeleton flash: client flag is set).
            key={remountKey}
            defaultWeekStart={weekStart}
            events={events.map(toLibraryEvent)}
            // The library never re-derives from props on its own — it seeds
            // `localEvents` once and only re-seeds in place on a `resyncToken`
            // identity change (see the AGENTS.md resyncToken entry). This view
            // is fully server-driven (week nav -> router.replace -> RSC refetch
            // brings new `events` + `weekStart` together), so bumping the token
            // on `weekStart` is exactly the re-seed trigger; without it,
            // week-windowed events would render an empty grid on in-view nav.
            // The zone is in it too: the server sends an all-day event as that
            // zone's midnights, so a first load's zone refresh brings new times
            // for the same week.
            resyncToken={`${weekStart} ${timeZone}`}
            hourStart={hourStart}
            hourCount={hourCount}
            use24h={use24h}
            // The library popover already shows the location and description
            // (present only when shared); this adds the shared blocks.
            renderEventPopover={(e) => {
              const blocks = sharedBlocks.get(e.id)
              return blocks === undefined ? null : <SharedDetailsView blocks={blocks} />
            }}
            onWeekChange={(week) => {
              // Reporting the week the prop already shows means the navigations merged into
              // none (no prop change will follow), so nothing is in flight.
              setReportedWeeks((weeks) => (week === weekStart ? [] : [...weeks, week]))
              const params = new URLSearchParams(window.location.search)
              params.set('week', week)
              // Programmatic nav under view transitions must run inside a React
              // transition or the browser aborts it (InvalidStateError); same as
              // calendar-navigator.tsx's navigate.
              React.startTransition(() =>
                router.replace(`?${params.toString()}`, { scroll: false }),
              )
            }}
          />
        </div>
      </div>
    </div>
  )
}
