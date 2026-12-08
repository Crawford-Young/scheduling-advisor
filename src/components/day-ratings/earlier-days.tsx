import * as React from 'react'
import { RATING_EDIT_DAYS_BACK } from '@/lib/day-rating'
import { earlierDaysToRate, type YearHeatmap } from '@/lib/day-rating-views'

// "Rate or change an earlier day": the same sheet as a heatmap square, as a
// plain list. The 12 px squares are too small a target (WCAG 2.2 target size),
// so every day in the edit window, rated or missed, is also a full-height row
// here, for touch and keyboard alike. The row names the day the way the
// heatmap square does ("4 of 5, Good" / "missed").

const HEADING_ID = 'earlier-days-heading'

export interface EarlierDaysProps {
  readonly heatmap: YearHeatmap
  /** Opens the day's sheet; `opener` (the pressed row, if it is still there) gets focus back on close. */
  readonly onEditDay: (date: string, opener: HTMLElement) => void
}

export function EarlierDays({ heatmap, onEditDay }: EarlierDaysProps): React.JSX.Element | null {
  const days = earlierDaysToRate(heatmap)
  if (days.length === 0) return null
  return (
    <section aria-labelledby={HEADING_ID} className="space-y-2">
      <div>
        <h3 id={HEADING_ID} tabIndex={-1} data-earlier-heading="" className="text-sm font-semibold">
          Rate or change an earlier day
        </h3>
        <p className="text-muted-foreground text-sm">
          Yesterday and the {RATING_EDIT_DAYS_BACK - 1} days before it, newest first. Tap a day to
          rate it or change its rating.
        </p>
      </div>
      <ul className="border-border max-h-72 divide-y overflow-y-auto rounded-lg border">
        {days.map((day) => (
          <li key={day.date}>
            <button
              type="button"
              aria-haspopup="dialog"
              data-earlier-row={day.date}
              onClick={(event) => onEditDay(day.date, event.currentTarget)}
              className="hover:bg-muted focus-visible:ring-ring flex min-h-11 w-full items-center px-3 py-2 text-left text-sm focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
            >
              {day.label}
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}
