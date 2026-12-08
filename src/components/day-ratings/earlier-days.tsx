import * as React from 'react'
import { RATING_EDIT_DAYS_BACK } from '@/lib/day-rating'
import { earlierDaysToRate, longDayName, type YearHeatmap } from '@/lib/day-rating-views'

// "Rate an earlier day": the same sheet as a heatmap square, as a plain list.
// The 12 px squares are too small a target (WCAG 2.2 target size), so every
// unrated day in the edit window is also a full-height row here, for touch and
// keyboard alike.

const HEADING_ID = 'earlier-days-heading'

export interface EarlierDaysProps {
  readonly heatmap: YearHeatmap
  /** Opens the day's sheet; `opener` (the pressed row) gets focus back on close. */
  readonly onEditDay: (date: string, opener: HTMLElement) => void
}

export function EarlierDays({ heatmap, onEditDay }: EarlierDaysProps): React.JSX.Element | null {
  const days = earlierDaysToRate(heatmap)
  if (days.length === 0) return null
  return (
    <section aria-labelledby={HEADING_ID} className="space-y-2">
      <div>
        <h3 id={HEADING_ID} className="text-sm font-semibold">
          Rate an earlier day
        </h3>
        <p className="text-muted-foreground text-sm">
          Days with no rating from the last {RATING_EDIT_DAYS_BACK} days, newest first.
        </p>
      </div>
      <ul className="border-border max-h-72 divide-y overflow-y-auto rounded-lg border">
        {days.map((day) => (
          <li key={day.date}>
            <button
              type="button"
              aria-haspopup="dialog"
              onClick={(event) => onEditDay(day.date, event.currentTarget)}
              className="hover:bg-muted focus-visible:ring-ring flex min-h-11 w-full items-center px-3 py-2 text-left text-sm focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
            >
              {longDayName(day.date)}: not rated
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
