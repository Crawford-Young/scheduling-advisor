'use client'

import * as React from 'react'
import {
  Button,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/lib/ui'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import type { DayRating } from '@/lib/day-rating'
import { longDayName } from '@/lib/day-rating-views'
import { DayRatingEditor } from './day-rating-editor'

// The small sheet a tapped day in the Your days heatmap opens: set, change or
// clear one earlier day's rating and its private note, up to RATING_EDIT_DAYS_BACK days back.
// Closing it (Done, Escape, outside) unmounts the editor, which saves an unsaved note. Radix
// traps focus inside; on close focus goes back to the tapped square or row, or, if a refresh
// removed it, to `fallbackFocus`.

export interface DayRatingSheetProps {
  /** The day being rated, `YYYY-MM-DD`; kept while the sheet closes. */
  readonly date: string
  readonly rating: DayRating | null
  /** The day's saved private note, if any. */
  readonly note: string | null
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  /**
   * What gets focus back on close. A dialog with no Radix trigger would
   * otherwise drop focus to <body>.
   */
  readonly returnFocusRef: React.RefObject<HTMLElement | null>
  /**
   * Where focus goes when the opener has left the page (a revalidated list
   * drops or remounts its rows); null from it leaves focus to Radix.
   */
  readonly fallbackFocus?: () => HTMLElement | null
}

export function DayRatingSheet({
  date,
  rating,
  note,
  open,
  onOpenChange,
  returnFocusRef,
  fallbackFocus,
}: DayRatingSheetProps): React.JSX.Element {
  function returnFocus(event: Event): void {
    const held = returnFocusRef.current
    const target = held?.isConnected === true ? held : (fallbackFocus?.() ?? null)
    if (target === null) return
    event.preventDefault()
    target.focus()
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className={DIALOG_GUTTER_CLASS} onCloseAutoFocus={returnFocus}>
        <DialogHeader>
          <DialogTitle>{longDayName(date)}</DialogTitle>
          <DialogDescription>
            Tap a rating to save it. Ratings and notes stay private.
          </DialogDescription>
        </DialogHeader>
        {/* Keyed by day: another day starts with no "Rating saved." or error. */}
        <DayRatingEditor
          key={date}
          date={date}
          rating={rating}
          note={note}
          label="How was this day?"
          subject="this day"
        />
        <DialogFooter>
          <DialogClose asChild>
            <Button type="button" variant="outline" className="min-h-11">
              Done
            </Button>
          </DialogClose>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
