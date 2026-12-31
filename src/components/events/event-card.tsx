'use client'
// One entry of the Events list (#802), one DOM at every width: below `lg` a
// stacked card (title and Track switch, then type and timing, then the
// week's progress beside the actions); from `lg` one row (title | timing |
// progress | switch | actions) whose fixed tracking and actions columns line
// up from row to row. Grid placement moves the parts; the DOM order (title,
// switch, timing, progress, actions) keeps the focus order the same in both.
// A series can open its own events in a full-width region under it, and a
// merged one offers "Undo merge" under its title while it can (cybond-specs#57).
import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ForGoals } from '@/components/goals/for-goals'
import type { EventListRowData, EventsListRowData, SeriesListRowData } from './event-table-rows'
import { UndoMergeButton } from './merge-series'
import {
  ColorDot,
  MUTED_LINE_CLASS,
  ONE_OFF_TYPE_LABEL,
  OneOffActions,
  OneOffTitleSuffix,
  OneOffTracking,
  SeriesActions,
  SeriesPatternLine,
  SeriesTitleSuffix,
  SeriesTracking,
  TrackSwitch,
  nextStartLabel,
  sessionCountLabel,
  useOneOffEntry,
  useSeriesEntry,
  type EntryDisplayProps,
} from './event-row-parts'

/** A series entry's own events: whether they are open, what shows, and the toggle's press. */
export interface SeriesEventsSlot {
  readonly open: boolean
  /** The events read for this series; null while they are on their way. */
  readonly panel: React.ReactNode
  readonly onToggle: () => void
}

export interface EventCardProps extends EntryDisplayProps {
  readonly row: EventsListRowData
  /** A series' own events, when the list offers them. */
  readonly seriesEvents?: SeriesEventsSlot
}

const META_LINE_CLASS = 'text-muted-foreground text-sm'

interface CardShellProps {
  readonly title: string
  readonly color: string | null
  readonly suffix: React.ReactNode
  /** A line under the title (a series' "for: <goal>"). */
  readonly below?: React.ReactNode
  readonly trackSwitch: React.ReactNode
  /** The type and timing lines. */
  readonly meta: React.ReactNode
  readonly tracking: React.ReactNode
  readonly actions: React.ReactNode
  /** A full-width region under the rest (a series' events). */
  readonly expansion?: React.ReactNode
}

function CardShell({
  title,
  color,
  suffix,
  below,
  trackSwitch,
  meta,
  tracking,
  actions,
  expansion,
}: CardShellProps): React.JSX.Element {
  return (
    // The first entry drops its top padding: the group heading's 44px toggle
    // leaves the same 12px under its label (cybond-specs#53).
    <li className="border-border grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b py-3 first:pt-0 last:border-b-0 max-[20rem]:flex max-[20rem]:flex-col max-[20rem]:items-start lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_8rem_auto_auto] lg:items-center">
      <div
        data-part="title"
        className="col-start-1 row-start-1 min-w-0 lg:col-start-1 lg:row-start-1"
      >
        {/* A mark or badge with no room beside the title goes under it, never squeezing it. */}
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <div className="flex min-w-0 items-center gap-2">
            <ColorDot color={color} />
            <h3 className="min-w-0 text-sm font-medium wrap-anywhere">{title}</h3>
          </div>
          {suffix}
        </div>
        {below}
      </div>
      <div data-part="switch" className="col-start-2 row-start-1 lg:col-start-4 lg:row-start-1">
        {trackSwitch}
      </div>
      <div
        data-part="meta"
        className="col-span-2 col-start-1 row-start-2 min-w-0 lg:col-span-1 lg:col-start-2 lg:row-start-1"
      >
        {meta}
      </div>
      <div
        data-part="tracking"
        className="col-start-1 row-start-3 min-w-0 lg:col-start-3 lg:row-start-1"
      >
        {tracking}
      </div>
      <div
        data-part="actions"
        className="col-start-2 row-start-3 shrink-0 lg:col-start-5 lg:row-start-1 lg:w-44"
      >
        {actions}
      </div>
      {expansion}
    </li>
  )
}

interface SeriesEventsToggleProps {
  readonly title: string
  readonly regionId: string
  readonly slot: SeriesEventsSlot
}

function SeriesEventsToggle({ title, regionId, slot }: SeriesEventsToggleProps): React.JSX.Element {
  return (
    <button
      type="button"
      aria-expanded={slot.open}
      aria-controls={regionId}
      // Spelled out: a list of series would otherwise read "Events" many times over.
      aria-label={`Events, ${title}`}
      onClick={slot.onToggle}
      className="hover:bg-border/60 dark:hover:bg-border focus-visible:ring-ring -mx-2 inline-flex min-h-11 items-center gap-1 rounded-md px-2 text-sm focus-visible:ring-2 focus-visible:outline-none"
    >
      <ChevronDown
        className={cn('size-4 transition-transform', !slot.open && '-rotate-90')}
        aria-hidden
      />
      Events
    </button>
  )
}

function SeriesEventsRegion({
  regionId,
  slot,
}: Omit<SeriesEventsToggleProps, 'title'>): React.JSX.Element {
  const loading = slot.open && slot.panel === null
  return (
    <>
      {/* Outside the hidden region and always mounted, so filling it is announced. Empty, it
          is out of the grid's flow and adds no row. */}
      <p
        role="status"
        className="text-muted-foreground col-span-full pt-2 pl-5 text-sm empty:absolute empty:p-0"
      >
        {loading ? 'Loading events…' : null}
      </p>
      <div id={regionId} hidden={!slot.open} className="col-span-full pt-2 pl-5">
        {slot.open && slot.panel}
      </div>
    </>
  )
}

interface SeriesCardProps extends EntryDisplayProps {
  readonly row: SeriesListRowData
  readonly seriesEvents?: SeriesEventsSlot
}

function SeriesCard({ row, seriesEvents, ...display }: SeriesCardProps): React.JSX.Element {
  const { series } = row
  const entry = useSeriesEntry(row, display)
  const next = nextStartLabel(row.nextStartIso, display.use24h, display.timeZone)
  const regionId = `${React.useId()}-events`

  return (
    <CardShell
      title={series.title}
      color={series.color}
      suffix={<SeriesTitleSuffix fixed={series.fixed} />}
      below={
        <>
          <ForGoals goals={row.goals} className="pl-5" />
          {row.undoClosed && (
            <p className="text-muted-foreground pt-1 pl-5 text-sm">
              This merge can no longer be undone: the series was changed since.
            </p>
          )}
          {row.undoMergeId !== null && (
            <div className="pt-1 pl-5">
              <UndoMergeButton
                mergeId={row.undoMergeId}
                title={series.title}
                usesGear={series.usesGear}
              />
            </div>
          )}
        </>
      }
      trackSwitch={
        <TrackSwitch
          title={series.title}
          checked={entry.tracked}
          onCheckedChange={entry.toggleTracked}
        />
      }
      meta={
        <>
          <SeriesPatternLine title={series.title} entry={entry} className={META_LINE_CLASS} />
          {next !== null && <p className={MUTED_LINE_CLASS}>{next}</p>}
          <p className={MUTED_LINE_CLASS}>{sessionCountLabel(row.upcomingCount, row.pastCount)}</p>
          {seriesEvents && (
            <SeriesEventsToggle title={series.title} regionId={regionId} slot={seriesEvents} />
          )}
        </>
      }
      tracking={<SeriesTracking row={row} tracked={entry.tracked} className="max-w-48 lg:w-32" />}
      actions={<SeriesActions title={series.title} entry={entry} className="shrink-0" />}
      expansion={seriesEvents && <SeriesEventsRegion regionId={regionId} slot={seriesEvents} />}
    />
  )
}

function OneOffCard({
  row,
  ...display
}: EntryDisplayProps & { readonly row: EventListRowData }): React.JSX.Element {
  const { event } = row
  const entry = useOneOffEntry(row, display)

  return (
    <CardShell
      title={event.title}
      color={event.color}
      suffix={<OneOffTitleSuffix fixed={event.fixed} isCompleted={entry.isCompleted} />}
      trackSwitch={
        <TrackSwitch
          title={event.title}
          checked={entry.tracked}
          onCheckedChange={entry.toggleTracked}
        />
      }
      meta={<p className={META_LINE_CLASS}>{`${ONE_OFF_TYPE_LABEL} · ${entry.when}`}</p>}
      tracking={<OneOffTracking tracked={entry.tracked} isCompleted={entry.isCompleted} />}
      actions={<OneOffActions title={event.title} entry={entry} className="shrink-0" />}
    />
  )
}

/** One entry of the Events list: a series or a one-off, a card below `lg` and a row from `lg`. */
export function EventCard({ row, seriesEvents, ...display }: EventCardProps): React.JSX.Element {
  return row.kind === 'series' ? (
    <SeriesCard row={row} seriesEvents={seriesEvents} {...display} />
  ) : (
    <OneOffCard row={row} {...display} />
  )
}
