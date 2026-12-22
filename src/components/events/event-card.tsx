'use client'
// One entry of the Events list (#802), one DOM at every width: below `sm` a
// stacked card (title and Track switch, then type and timing, then the
// week's progress beside the actions); from `sm` one row (title | timing |
// progress | switch | actions) whose fixed tracking and actions columns line
// up from row to row. Grid placement moves the parts; the DOM order (title,
// switch, timing, progress, actions) keeps the focus order the same in both.
import * as React from 'react'
import { ForGoals } from '@/components/goals/for-goals'
import type { EventListRowData, EventsListRowData, SeriesListRowData } from './event-table-rows'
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
  useOneOffEntry,
  useSeriesEntry,
  type EntryDisplayProps,
} from './event-row-parts'

export interface EventCardProps extends EntryDisplayProps {
  readonly row: EventsListRowData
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
}: CardShellProps): React.JSX.Element {
  return (
    // The first entry drops its top padding: the group heading's 44px toggle
    // leaves the same 12px under its label (cybond-specs#53).
    <li className="border-border grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 border-b py-3 first:pt-0 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_8rem_auto_auto] sm:items-center sm:gap-x-4">
      <div
        data-part="title"
        className="col-start-1 row-start-1 min-w-0 sm:col-start-1 sm:row-start-1"
      >
        <div className="flex min-w-0 items-center gap-2">
          <ColorDot color={color} />
          <h3 className="min-w-0 text-sm font-medium wrap-anywhere">{title}</h3>
          {suffix}
        </div>
        {below}
      </div>
      <div data-part="switch" className="col-start-2 row-start-1 sm:col-start-4 sm:row-start-1">
        {trackSwitch}
      </div>
      <div
        data-part="meta"
        className="col-span-2 col-start-1 row-start-2 min-w-0 sm:col-span-1 sm:col-start-2 sm:row-start-1"
      >
        {meta}
      </div>
      <div
        data-part="tracking"
        className="col-start-1 row-start-3 min-w-0 sm:col-start-3 sm:row-start-1"
      >
        {tracking}
      </div>
      <div
        data-part="actions"
        className="col-start-2 row-start-3 shrink-0 sm:col-start-5 sm:row-start-1 sm:w-33"
      >
        {actions}
      </div>
    </li>
  )
}

function SeriesCard({
  row,
  ...display
}: EntryDisplayProps & { readonly row: SeriesListRowData }): React.JSX.Element {
  const { series } = row
  const entry = useSeriesEntry(row, display)
  const next = nextStartLabel(row.nextStartIso, display.use24h, display.timeZone)

  return (
    <CardShell
      title={series.title}
      color={series.color}
      suffix={<SeriesTitleSuffix fixed={series.fixed} />}
      below={<ForGoals goals={row.goals} className="pl-5" />}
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
        </>
      }
      tracking={<SeriesTracking row={row} tracked={entry.tracked} className="max-w-48 sm:w-32" />}
      actions={<SeriesActions title={series.title} entry={entry} className="shrink-0" />}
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

/** One entry of the Events list: a series or a one-off, a card on phones and a row from `sm`. */
export function EventCard({ row, ...display }: EventCardProps): React.JSX.Element {
  return row.kind === 'series' ? (
    <SeriesCard row={row} {...display} />
  ) : (
    <OneOffCard row={row} {...display} />
  )
}
