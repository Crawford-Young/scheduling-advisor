'use client'
// One entry of the Events list (#802), one DOM at every width. From `xl` it is
// one slim line (expander | name | days, time and next | week | switch |
// actions) whose fixed columns line up from row to row; below that, two lines
// (name and switch, then timing, week and actions). Grid placement moves the
// parts; the DOM order follows the wide line, so focus does too. A series'
// expander opens what the line has no room for (its full next start, session
// counts, week, goals, merge Undo) over its own events.
import * as React from 'react'
import { ChevronDown } from 'lucide-react'
import { cn } from '@/lib/utils'
import { ForGoals } from '@/components/goals/for-goals'
import type { EventListRowData, EventsListRowData, SeriesListRowData } from './event-table-rows'
import { MERGE_EXPANDER_ATTRIBUTE, UndoMergeButton } from './merge-series'
import {
  ColorDot,
  MUTED_LINE_CLASS,
  ONE_OFF_TYPE_LABEL,
  OneOffActions,
  OneOffTitleSuffix,
  OneOffTracking,
  SeriesActions,
  SeriesPatternLine,
  SeriesProgress,
  SeriesTitleSuffix,
  SeriesTracking,
  TrackSwitch,
  nextStartLabel,
  sessionCountLabel,
  shortNextLabel,
  useOneOffEntry,
  useSeriesEntry,
  type EntryDisplayProps,
  type SeriesEntry,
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

const NEXT_CLASS = 'text-muted-foreground truncate text-xs'

interface CardShellProps {
  readonly title: string
  readonly color: string | null
  readonly suffix: React.ReactNode
  /** The title in full on as many lines as it takes: a one-off has no expander to hold it. */
  readonly wrapTitle?: boolean
  /** A series' expander; a one-off has nothing behind one. */
  readonly expander?: React.ReactNode
  readonly trackSwitch: React.ReactNode
  /** The days and time, then the next start. */
  readonly meta: React.ReactNode
  readonly tracking: React.ReactNode
  readonly actions: React.ReactNode
  /**
   * Below `xl`, the week's word goes under the words, not beside them: a one-off's
   * four actions leave no room to print its date beside "Not done".
   */
  readonly stacked?: boolean
  /** A full-width region under the rest (a series' details and events). */
  readonly expansion?: React.ReactNode
}

function CardShell({
  title,
  color,
  suffix,
  wrapTitle = false,
  expander,
  trackSwitch,
  meta,
  tracking,
  actions,
  stacked = false,
  expansion,
}: CardShellProps): React.JSX.Element {
  return (
    // Below `xl` the first column is only the chevron's icon wide, so names start by the edge.
    <li className="border-border grid grid-cols-[1rem_minmax(0,1fr)_auto_2.75rem] items-center gap-x-2 border-b py-1 last:border-b-0 xl:grid-cols-[2.75rem_minmax(0,2fr)_minmax(0,5fr)_3.5rem_2.75rem_11rem] xl:py-0">
      {expander && (
        // Above the name, which its 44px target reaches into.
        <div data-part="expander" className="relative z-10 col-start-1 row-start-1">
          {expander}
        </div>
      )}
      <div
        data-part="title"
        className={cn(
          'row-start-1 flex min-h-11 min-w-0 items-center gap-2 xl:col-start-2',
          expander ? 'col-span-2 col-start-2' : 'col-span-3 col-start-1',
          // A one-off has no days to print, so its name runs on up to the date (9.5rem, a gap).
          wrapTitle ? 'xl:col-span-2 xl:pr-40' : 'xl:col-span-1',
        )}
      >
        <ColorDot color={color} />
        <h3
          className={cn('min-w-0 text-sm font-medium', wrapTitle ? 'wrap-anywhere' : 'truncate')}
          title={title}
        >
          {title}
        </h3>
        {suffix}
      </div>
      {/* The second line below `xl`; on the wide line its two parts take their own columns. */}
      <div
        className={cn(
          'col-span-2 col-start-1 row-start-2 flex min-h-11 min-w-0 max-[22.5rem]:col-span-full xl:contents',
          stacked ? 'flex-col justify-center' : 'items-center gap-2',
        )}
      >
        <div
          data-part="meta"
          className={cn(
            'min-w-0 xl:col-start-3 xl:row-start-1 xl:grid xl:grid-cols-[minmax(0,1fr)_9.5rem] xl:items-center xl:gap-x-2',
            !stacked && 'flex-1',
          )}
        >
          {meta}
        </div>
        {/* A flex box, so the text is centred on the line, not on a taller line's baseline. */}
        <div data-part="tracking" className="flex shrink-0 xl:col-start-4 xl:row-start-1">
          {tracking}
        </div>
      </div>
      <div
        data-part="switch"
        className="col-start-4 row-start-1 justify-self-end xl:col-start-5 xl:row-start-1"
      >
        {trackSwitch}
      </div>
      <div
        data-part="actions"
        className="col-span-2 col-start-3 row-start-2 shrink-0 justify-self-end max-[22.5rem]:col-span-full max-[22.5rem]:col-start-1 max-[22.5rem]:row-start-3 xl:col-span-1 xl:col-start-6 xl:row-start-1 xl:w-44"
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
  /** The merge this series can still undo, for "Merge series" to hand focus to. */
  readonly mergeId?: string | null
}

function SeriesEventsToggle({
  title,
  regionId,
  slot,
  mergeId,
}: SeriesEventsToggleProps): React.JSX.Element {
  return (
    <button
      type="button"
      aria-expanded={slot.open}
      aria-controls={regionId}
      // Spelled out: a list of series would otherwise read "Events" many times over.
      aria-label={`Events, ${title}`}
      title="Events"
      onClick={slot.onToggle}
      {...{ [MERGE_EXPANDER_ATTRIBUTE]: mergeId ?? undefined }}
      // Pulled left below `xl`, so the icon sits at the edge and the target stays 44px.
      className="hover:bg-border/60 dark:hover:bg-border focus-visible:ring-ring -ml-3.5 inline-flex size-11 min-h-11 items-center justify-center rounded-md focus-visible:ring-2 focus-visible:outline-none xl:ml-0"
    >
      <ChevronDown
        className={cn('size-4 transition-transform', !slot.open && '-rotate-90')}
        aria-hidden
      />
    </button>
  )
}

interface SeriesDetailsProps {
  readonly row: SeriesListRowData
  readonly entry: SeriesEntry
  /** "Next <date>" in full; null when nothing is scheduled. */
  readonly next: string | null
}

/** What the slim line has no room for, above the series' own events. */
function SeriesDetails({ row, entry, next }: SeriesDetailsProps): React.JSX.Element {
  const { series } = row
  const listed = entry.times.length > 1 || (series.dayVariants?.length ?? 0) > 0
  const rest = [
    ...entry.times,
    ...entry.notes,
    ...(entry.zoneNote === null ? [] : [entry.zoneNote]),
  ]
  // The days and time in full, whatever the line cuts; several of them go one per line.
  const words = listed ? entry.pattern : [entry.pattern, ...rest].join(' · ')
  return (
    <div className="space-y-2">
      <p className="text-sm font-medium wrap-anywhere">{series.title}</p>
      <p className="text-muted-foreground text-sm wrap-anywhere">{words}</p>
      {listed && (
        <ul className="text-muted-foreground text-sm wrap-anywhere">
          {rest.map((piece) => (
            <li key={piece}>{piece}</li>
          ))}
        </ul>
      )}
      <div className={MUTED_LINE_CLASS}>
        {next !== null && <p>{next}</p>}
        <p>{sessionCountLabel(row.upcomingCount, row.pastCount)}</p>
      </div>
      {entry.tracked && (
        <SeriesProgress
          title={series.title}
          completed={row.completedThisWeek}
          target={series.weeklyTarget}
          streak={row.streak}
          className="max-w-48"
        />
      )}
      <ForGoals goals={row.goals} />
      {row.undoClosed && (
        <p className="text-muted-foreground text-sm">
          This merge can no longer be undone: the series was changed since.
        </p>
      )}
      {row.undoMergeId !== null && (
        <UndoMergeButton
          mergeId={row.undoMergeId}
          title={series.title}
          usesGear={series.usesGear}
        />
      )}
    </div>
  )
}

function SeriesEventsRegion({
  regionId,
  slot,
  details,
}: Pick<SeriesEventsToggleProps, 'regionId' | 'slot'> & {
  readonly details: React.ReactNode
}): React.JSX.Element {
  const loading = slot.open && slot.panel === null
  return (
    <>
      <div id={regionId} hidden={!slot.open} className="col-span-full space-y-3 py-2 pl-6 xl:pl-13">
        {slot.open && details}
        {slot.open && slot.panel}
      </div>
      {/* Outside the hidden region and always mounted, so filling it is announced. Empty, it
          is out of the grid's flow and adds no row. */}
      <p
        role="status"
        className="text-muted-foreground col-span-full pb-2 pl-6 text-sm empty:absolute empty:p-0 xl:pl-13"
      >
        {loading ? 'Loading events…' : null}
      </p>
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
  const next = nextStartLabel(row, display.use24h, display.timeZone)
  const shortNext = shortNextLabel(row, display.use24h, display.timeZone)
  const regionId = `${React.useId()}-events`

  return (
    <CardShell
      title={series.title}
      color={series.color}
      suffix={<SeriesTitleSuffix fixed={series.fixed} />}
      expander={
        seriesEvents && (
          <SeriesEventsToggle
            title={series.title}
            regionId={regionId}
            slot={seriesEvents}
            mergeId={row.undoMergeId}
          />
        )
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
          <SeriesPatternLine
            title={series.title}
            entry={entry}
            // With nothing next, the line has the next date's column too.
            className={next === null ? 'xl:col-span-2' : undefined}
          />
          {next !== null && (
            <p className={NEXT_CLASS} title={next}>
              {shortNext}
            </p>
          )}
        </>
      }
      tracking={<SeriesTracking row={row} tracked={entry.tracked} />}
      actions={<SeriesActions title={series.title} entry={entry} className="shrink-0" />}
      expansion={
        seriesEvents && (
          <SeriesEventsRegion
            regionId={regionId}
            slot={seriesEvents}
            details={<SeriesDetails row={row} entry={entry} next={next} />}
          />
        )
      }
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
      wrapTitle
      trackSwitch={
        <TrackSwitch
          title={event.title}
          checked={entry.tracked}
          onCheckedChange={entry.toggleTracked}
        />
      }
      meta={
        <>
          {/* The name and the date need the room, and a lone date already says "once". */}
          <p className="sr-only">{ONE_OFF_TYPE_LABEL}</p>
          <p className={cn(NEXT_CLASS, 'xl:col-start-2')} title={entry.when}>
            {entry.shortWhen}
          </p>
        </>
      }
      tracking={<OneOffTracking tracked={entry.tracked} isCompleted={entry.isCompleted} />}
      actions={<OneOffActions title={event.title} entry={entry} className="shrink-0" />}
      stacked
    />
  )
}

/** One entry of the Events list: a series or a one-off. */
export function EventCard({ row, seriesEvents, ...display }: EventCardProps): React.JSX.Element {
  return row.kind === 'series' ? (
    <SeriesCard row={row} seriesEvents={seriesEvents} {...display} />
  ) : (
    <OneOffCard row={row} {...display} />
  )
}
