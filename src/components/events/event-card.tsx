'use client'
// The phone layout of an Events entry (below `sm`): a stacked card with the
// title and Track switch on top, type and timing under it, then the week's
// progress beside the actions. Same row data, hooks and pieces as the table
// row (`event-row-parts.tsx`); only the arrangement differs, so every control
// fits a 320px screen instead of scrolling off it.
import * as React from 'react'
import { ForGoals } from '@/components/goals/for-goals'
import type { EventTableRowData, EventsTableRowData, SeriesTableRowData } from './event-table-rows'
import {
  ColorDot,
  MUTED_LINE_CLASS,
  ONE_OFF_TYPE_LABEL,
  OneOffActions,
  OneOffTitleSuffix,
  OneOffTracking,
  SERIES_TYPE_LABEL,
  SeriesActions,
  SeriesTitleSuffix,
  SeriesTracking,
  TrackSwitch,
  nextStartLabel,
  useOneOffEntry,
  useSeriesEntry,
  type EntryDisplayProps,
} from './event-row-parts'

export interface EventCardProps extends EntryDisplayProps {
  readonly row: EventsTableRowData
}

const META_LINE_CLASS = 'text-muted-foreground text-sm'

interface CardShellProps {
  readonly title: string
  readonly color: string | null
  readonly suffix: React.ReactNode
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
  trackSwitch,
  meta,
  tracking,
  actions,
}: CardShellProps): React.JSX.Element {
  return (
    // The first card drops its top padding: the list's gap already parts it from the sort row.
    <li className="border-border space-y-1 border-b py-3 first:pt-0 last:border-b-0">
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <ColorDot color={color} />
          <h2 className="min-w-0 text-sm font-medium wrap-anywhere">{title}</h2>
          {suffix}
        </div>
        {trackSwitch}
      </div>
      {meta}
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">{tracking}</div>
        {actions}
      </div>
    </li>
  )
}

function SeriesCard({
  row,
  ...display
}: EntryDisplayProps & { readonly row: SeriesTableRowData }): React.JSX.Element {
  const { series } = row
  const entry = useSeriesEntry(row, display)
  const next = nextStartLabel(row.nextStartIso, display.use24h)

  return (
    <CardShell
      title={series.title}
      color={series.color}
      suffix={<SeriesTitleSuffix fixed={series.fixed} />}
      trackSwitch={
        <TrackSwitch
          title={series.title}
          checked={entry.tracked}
          onCheckedChange={entry.toggleTracked}
          showLabel
        />
      }
      meta={
        <>
          <p className={META_LINE_CLASS}>{`${SERIES_TYPE_LABEL} · ${entry.pattern}`}</p>
          {next !== null && <p className={MUTED_LINE_CLASS}>{next}</p>}
          <ForGoals goals={row.goals} />
        </>
      }
      tracking={<SeriesTracking row={row} tracked={entry.tracked} className="max-w-48" />}
      actions={<SeriesActions title={series.title} entry={entry} className="shrink-0" />}
    />
  )
}

function OneOffCard({
  row,
  ...display
}: EntryDisplayProps & { readonly row: EventTableRowData }): React.JSX.Element {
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
          showLabel
        />
      }
      meta={<p className={META_LINE_CLASS}>{`${ONE_OFF_TYPE_LABEL} · ${entry.when}`}</p>}
      tracking={<OneOffTracking tracked={entry.tracked} isCompleted={entry.isCompleted} />}
      actions={<OneOffActions title={event.title} entry={entry} className="shrink-0" />}
    />
  )
}

/** One entry of the Events list on phones: a series or a one-off, as a stacked card. */
export function EventCard({ row, ...display }: EventCardProps): React.JSX.Element {
  return row.kind === 'series' ? (
    <SeriesCard row={row} {...display} />
  ) : (
    <OneOffCard row={row} {...display} />
  )
}
