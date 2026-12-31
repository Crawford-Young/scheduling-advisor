import * as React from 'react'
import { cn } from '@/lib/utils'
import { daysBefore } from '@/lib/day-rating'
import {
  earlierDaysToRate,
  ratingSummaryText,
  type HeatmapDay,
  type YearHeatmap,
} from '@/lib/day-rating-views'
import { RatingGrid } from './rating-grid'
import {
  CELL_FOCUS_CLASS,
  NOT_RATED_CLASS,
  OPEN_CLASS,
  RATING_FILL_CLASSES,
  gridCellProps,
} from './rating-styles'

// The GitHub-style year of days (cybond-specs#34): one column per ISO week,
// Monday at the top, today in the last column. Wider than a phone, so it
// scrolls sideways in its own box and opens at today.

const SUMMARY_ID = 'your-year-summary'
// Only every other weekday is labelled, as on GitHub, so the labels never crowd.
const WEEKDAY_LABELS = ['Mon', '', 'Wed', '', 'Fri', '', ''] as const

// Today is left out: its own card asks, so there is one writer of today's rating.
// The squares are 12 px, 24 px apart (WCAG 2.2 target size, by its spacing
// exception); the hint points at the full-size rows (EarlierDays) and at the
// 44 px field that reads any square (DayLookup, #239).
// It names only what is there to tap: a new account has fewer days than the edit window.
function editHint(openable: readonly HeatmapDay[], heatmap: YearHeatmap): string | undefined {
  if (openable.length === 0) return undefined
  const back = Math.max(
    ...openable.filter((day) => day.editable).map((day) => daysBefore(day.date, heatmap.today)),
  )
  const recent = back === 1 ? 'yesterday' : `yesterday or any day up to ${back} days back`
  const older = openable.some((day) => !day.editable) ? ', or an older rated day to read it' : ''
  const lists =
    earlierDaysToRate(heatmap).length === 0
      ? ''
      : 'The lists below hold the same days as full-size rows, and '
  return `Tap ${recent} to rate it${older}. ${lists}"Look up a day" reads any square.`
}
// What marks a cell that opens the day's sheet, for RatingGrid and for AT.
const OPENS_SHEET = { 'data-activate': '', 'aria-haspopup': 'dialog' } as const

export interface YearHeatmapViewProps {
  readonly heatmap: YearHeatmap
  /**
   * Opens a day's sheet (its date and the activated cell, which gets focus back): a day from
   * yesterday back to `RATING_EDIT_DAYS_BACK` (`src/lib/day-rating.ts`) to rate it, an older rated day to read it.
   * Without it every day is view-only.
   */
  readonly onEditDay?: (date: string, opener: HTMLElement) => void
}

/** Rated days take their rating's fill; a missed day is grey; an open one an outline. */
function cellClass(day: HeatmapDay): string {
  if (day.rating !== null) return RATING_FILL_CLASSES[day.rating]
  return day.state === 'open' ? OPEN_CLASS : NOT_RATED_CLASS
}

/** A day in the edit window opens to be rated; an older one only when it has a rating to read. */
function opensSheet(day: HeatmapDay, today: string): boolean {
  if (day.date === today) return false
  return day.editable || day.rating !== null
}

export function YearHeatmapView({ heatmap, onEditDay }: YearHeatmapViewProps): React.JSX.Element {
  const editing = onEditDay !== undefined
  const openable = editing
    ? heatmap.rows
        .flat()
        .filter((day): day is HeatmapDay => day !== null && opensSheet(day, heatmap.today))
    : []
  return (
    <div className="space-y-3">
      <p id={SUMMARY_ID} className="text-sm">
        {ratingSummaryText(heatmap.summary)}
      </p>
      <RatingGrid
        label="Your year of days"
        describedBy={SUMMARY_ID}
        hint={editHint(openable, heatmap)}
        onActivate={editing ? (cell) => onEditDay(cell.dataset.date!, cell) : undefined}
        scroll
        className="flex w-max flex-col gap-3"
        aside={
          <div
            data-weekdays=""
            aria-hidden="true"
            className="text-muted-foreground flex shrink-0 flex-col gap-3 pt-5 text-[0.625rem] leading-3"
          >
            {WEEKDAY_LABELS.map((label, index) => (
              <span key={index} className="h-3">
                {label}
              </span>
            ))}
          </div>
        }
        header={
          <div
            data-months=""
            aria-hidden="true"
            className="text-muted-foreground mb-1 flex h-4 w-max gap-3 text-[0.625rem] leading-4"
          >
            {heatmap.months.map((month, index) => (
              <span key={index} className="w-3 shrink-0 whitespace-nowrap">
                {month}
              </span>
            ))}
          </div>
        }
      >
        {heatmap.rows.map((row, rowIndex) => (
          <div role="row" key={rowIndex} className="flex gap-3">
            {row.map((day, colIndex) =>
              day === null ? (
                <div role="gridcell" key={colIndex} className="size-3" />
              ) : (
                <div
                  role="gridcell"
                  key={day.date}
                  aria-label={day.label}
                  data-rating={day.rating ?? undefined}
                  data-state={day.state}
                  data-date={day.date}
                  {...(editing && opensSheet(day, heatmap.today) && OPENS_SHEET)}
                  {...gridCellProps(rowIndex, colIndex, day.date === heatmap.today)}
                  className={cn('size-3 rounded-sm', CELL_FOCUS_CLASS, cellClass(day))}
                />
              ),
            )}
          </div>
        ))}
      </RatingGrid>
    </div>
  )
}
