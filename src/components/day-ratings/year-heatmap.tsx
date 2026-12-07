import * as React from 'react'
import { cn } from '@/lib/utils'
import { ratingSummaryText, type YearHeatmap } from '@/lib/day-rating-views'
import { RatingGrid } from './rating-grid'
import {
  CELL_FOCUS_CLASS,
  NOT_RATED_CLASS,
  RATING_FILL_CLASSES,
  gridCellProps,
} from './rating-styles'

// The GitHub-style year of days (cybond-specs#34): one column per ISO week,
// Monday at the top, today in the last column. Wider than a phone, so it
// scrolls sideways in its own box and opens at today.

const SUMMARY_ID = 'your-year-summary'
// Only every other weekday is labelled, as on GitHub, so the labels never crowd.
const WEEKDAY_LABELS = ['Mon', '', 'Wed', '', 'Fri', '', ''] as const

export interface YearHeatmapViewProps {
  readonly heatmap: YearHeatmap
}

export function YearHeatmapView({ heatmap }: YearHeatmapViewProps): React.JSX.Element {
  return (
    <div className="space-y-3">
      <p id={SUMMARY_ID} className="text-sm">
        {ratingSummaryText(heatmap.summary)}
      </p>
      <RatingGrid
        label="Your year of days"
        describedBy={SUMMARY_ID}
        scroll
        className="flex w-max flex-col gap-0.75"
        aside={
          <div
            data-weekdays=""
            aria-hidden="true"
            className="text-muted-foreground flex shrink-0 flex-col gap-0.75 pt-5 text-[0.625rem] leading-3"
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
            className="text-muted-foreground mb-1 flex h-4 w-max gap-0.75 text-[0.625rem] leading-4"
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
          <div role="row" key={rowIndex} className="flex gap-0.75">
            {row.map((day, colIndex) =>
              day === null ? (
                <div role="gridcell" key={colIndex} className="size-3" />
              ) : (
                <div
                  role="gridcell"
                  key={day.date}
                  aria-label={day.label}
                  data-rating={day.rating ?? undefined}
                  {...gridCellProps(rowIndex, colIndex, day.date === heatmap.today)}
                  className={cn(
                    'size-3 rounded-sm',
                    CELL_FOCUS_CLASS,
                    day.rating === null ? NOT_RATED_CLASS : RATING_FILL_CLASSES[day.rating],
                  )}
                />
              ),
            )}
          </div>
        ))}
      </RatingGrid>
    </div>
  )
}
