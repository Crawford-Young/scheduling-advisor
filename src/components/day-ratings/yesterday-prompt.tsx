'use client'

import * as React from 'react'
import type { DayRating } from '@/lib/day-rating'
import { longDayName } from '@/lib/day-rating-views'
import { DayRatingEditor } from './day-rating-editor'

// The one catch-up prompt (PROMPT_WINDOW_DAYS): yesterday, while it has no
// rating. Days before that are never asked about; they read as missed in the
// heatmap and open from there. Once shown for a day it stays until that day
// changes, so the save that rates yesterday does not pull the card (and the
// focus in it) out from under the tap.

const HEADING_ID = 'yesterday-prompt-heading'

export interface YesterdayPromptProps {
  /** Yesterday in the viewer's zone, `YYYY-MM-DD`. */
  readonly date: string
  /** Its saved rating, if any. */
  readonly rating: DayRating | null
  /** Its saved private note, if any. */
  readonly note: string | null
}

export function YesterdayPrompt({
  date,
  rating,
  note,
}: YesterdayPromptProps): React.JSX.Element | null {
  const [askedFor, setAskedFor] = React.useState<string | null>(rating === null ? date : null)
  // A new day with yesterday unrated: ask about it (state adjusted during render).
  if (rating === null && askedFor !== date) setAskedFor(date)
  if (askedFor !== date) return null

  return (
    <section
      aria-labelledby={HEADING_ID}
      className="border-border bg-card space-y-2 rounded-lg border px-4 py-3"
    >
      <div>
        <h3 id={HEADING_ID} className="text-sm font-semibold">
          Catch up on yesterday
        </h3>
        <p className="text-muted-foreground text-sm">{longDayName(date)}</p>
      </div>
      <DayRatingEditor
        key={date}
        date={date}
        rating={rating}
        note={note}
        label="How was yesterday?"
        subject="yesterday"
      />
    </section>
  )
}
