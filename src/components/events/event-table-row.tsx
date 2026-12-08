'use client'
import * as React from 'react'
import { TableCell, TableRow } from '@/lib/ui'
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

export interface EventTableRowProps extends EntryDisplayProps {
  readonly row: EventsTableRowData
}

interface TitleCellProps {
  readonly title: string
  readonly color: string | null
  readonly suffix: React.ReactNode
  /** A line under the title (a series' "for: <goal>"). */
  readonly below?: React.ReactNode
}

function TitleCell({ title, color, suffix, below }: TitleCellProps): React.JSX.Element {
  return (
    <TableCell className="py-2">
      <div className="flex min-w-40 items-center gap-2">
        <ColorDot color={color} />
        <span className="font-medium">{title}</span>
        {suffix}
      </div>
      {below}
    </TableCell>
  )
}

function SeriesTableRow({
  row,
  ...display
}: EntryDisplayProps & { readonly row: SeriesTableRowData }): React.JSX.Element {
  const { series } = row
  const entry = useSeriesEntry(row, display)
  const next = nextStartLabel(row.nextStartIso, display.use24h)

  return (
    <TableRow>
      <TitleCell
        title={series.title}
        color={series.color}
        suffix={<SeriesTitleSuffix fixed={series.fixed} />}
        below={<ForGoals goals={row.goals} className="pl-5" />}
      />
      <TableCell className="py-2">{SERIES_TYPE_LABEL}</TableCell>
      <TableCell className="py-2">
        <div className="flex min-w-36 flex-col">
          <span>{entry.pattern}</span>
          {next !== null && <span className={MUTED_LINE_CLASS}>{next}</span>}
        </div>
      </TableCell>
      <TableCell className="py-2">
        <SeriesTracking row={row} tracked={entry.tracked} className="w-32" />
      </TableCell>
      <TableCell className="py-0">
        <TrackSwitch
          title={series.title}
          checked={entry.tracked}
          onCheckedChange={entry.toggleTracked}
        />
      </TableCell>
      <TableCell className="py-0">
        <SeriesActions title={series.title} entry={entry} />
      </TableCell>
    </TableRow>
  )
}

function OneOffTableRow({
  row,
  ...display
}: EntryDisplayProps & { readonly row: EventTableRowData }): React.JSX.Element {
  const { event } = row
  const entry = useOneOffEntry(row, display)

  return (
    <TableRow>
      <TitleCell
        title={event.title}
        color={event.color}
        suffix={<OneOffTitleSuffix fixed={event.fixed} isCompleted={entry.isCompleted} />}
      />
      <TableCell className="py-2">{ONE_OFF_TYPE_LABEL}</TableCell>
      <TableCell className="py-2 whitespace-nowrap">{entry.when}</TableCell>
      <TableCell className="py-2">
        <OneOffTracking tracked={entry.tracked} isCompleted={entry.isCompleted} />
      </TableCell>
      <TableCell className="py-0">
        <TrackSwitch
          title={event.title}
          checked={entry.tracked}
          onCheckedChange={entry.toggleTracked}
        />
      </TableCell>
      <TableCell className="py-0">
        <OneOffActions title={event.title} entry={entry} />
      </TableCell>
    </TableRow>
  )
}

/** One row of the Events table (from `sm` up): a series or a one-off, with its switch and actions. */
export function EventTableRow({ row, ...display }: EventTableRowProps): React.JSX.Element {
  return row.kind === 'series' ? (
    <SeriesTableRow row={row} {...display} />
  ) : (
    <OneOffTableRow row={row} {...display} />
  )
}
