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
  Skeleton,
} from '@/lib/ui'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { cn } from '@/lib/utils'
import { DAY_RATING_LABELS, MAX_DAY_RATING, type DayRating } from '@/lib/day-rating'
import { longDayName } from '@/lib/day-rating-views'
import { readDayNote } from '@/server/actions/day-ratings'
import { DayRatingEditor } from './day-rating-editor'
import { noticeThen } from '@/lib/action-error-notice'

// The small sheet a tapped day in the Your days heatmap opens: set, change or
// clear one earlier day's rating and its private note, up to RATING_EDIT_DAYS_BACK days back.
// Closing it (Done, Escape, outside) unmounts the editor, which saves an unsaved note. Radix
// traps focus inside; on close focus goes back to the tapped square or row, or, if a refresh
// removed it, to `fallbackFocus`.
//
// A rated day past that window opens the same sheet read-only: its rating and its note as
// plain text, with nothing that edits. That note is not in the page: it is read for the owner
// when the sheet opens (`readDayNote`), again on every open, and held only while it is open.

const EDIT_DESCRIPTION = 'Tap a rating to save it. Ratings and notes stay private.'
const READ_ONLY_DESCRIPTION = 'This day can no longer be edited.'
const NOTE_LOADING = 'Loading note…'
const NOTE_EMPTY = 'No note for this day.'
const NOTE_LOAD_FAILED = 'Could not load the note. Close this and open the day again.'
const NOT_RATED = 'Not rated'

/** The read of a day's note: in flight, failed, or landed (null when the day has none). */
interface NoteLoad {
  readonly state: 'loading' | 'failed' | 'loaded'
  readonly note: string | null
}

const LOADING: NoteLoad = { state: 'loading', note: null }
const FAILED: NoteLoad = { state: 'failed', note: null }

/** Two lines in the note's place while it loads. */
function NoteSkeleton(): React.JSX.Element {
  return (
    <>
      <span className="sr-only">{NOTE_LOADING}</span>
      <div data-testid="note-skeleton" aria-hidden="true" className="flex flex-col gap-2 py-1">
        <Skeleton className="h-3 w-full" />
        <Skeleton className="h-3 w-2/3" />
      </div>
    </>
  )
}

interface DayReadoutProps {
  readonly date: string
  readonly rating: DayRating | null
}

/** One day's rating and note as text. Mounted per open, so each open reads the note afresh. */
function DayReadout({ date, rating }: DayReadoutProps): React.JSX.Element {
  const [load, setLoad] = React.useState<NoteLoad>(LOADING)
  React.useEffect(() => {
    let showing = true
    // A thrown action (network) reads as a failed load, never a crash.
    void readDayNote({ date })
      .catch(noticeThen(null))
      .then((result) => {
        if (!showing) return
        setLoad(
          result === null || 'error' in result
            ? FAILED
            : { state: 'loaded', note: result.data.note },
        )
      })
    return () => {
      showing = false
    }
  }, [date])

  return (
    <dl className="space-y-3 text-sm">
      <div className="space-y-1">
        <dt className="font-medium">Rating</dt>
        <dd>
          {rating === null
            ? NOT_RATED
            : `${rating} of ${MAX_DAY_RATING}, ${DAY_RATING_LABELS[rating]}`}
        </dd>
      </div>
      <div className="space-y-1">
        <dt className="font-medium">Note</dt>
        <dd>
          {load.state === 'failed' ? (
            <p role="alert" className="text-destructive-text">
              {NOTE_LOAD_FAILED}
            </p>
          ) : (
            // The note is the owner's text, shown as text: line breaks kept, never markup.
            <div
              aria-live="polite"
              className={cn(
                'break-words whitespace-pre-wrap',
                load.note === null && 'text-muted-foreground',
              )}
            >
              {load.note ?? (load.state === 'loading' ? <NoteSkeleton /> : NOTE_EMPTY)}
            </div>
          )}
        </dd>
      </div>
    </dl>
  )
}

export interface DayRatingSheetProps {
  /** The day being rated, `YYYY-MM-DD`; kept while the sheet closes. */
  readonly date: string
  readonly rating: DayRating | null
  /** The day's saved private note, if any (unused when `readOnly`: it is read on open). */
  readonly note: string | null
  /** The day is past the edit window: show its rating and note, with nothing that edits. */
  readonly readOnly?: boolean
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
  readOnly = false,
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
            {readOnly ? READ_ONLY_DESCRIPTION : EDIT_DESCRIPTION}
          </DialogDescription>
        </DialogHeader>
        {/* Keyed by day: another day starts with no "Rating saved.", error or other day's note. */}
        {readOnly ? (
          <DayReadout key={date} date={date} rating={rating} />
        ) : (
          <DayRatingEditor
            key={date}
            date={date}
            rating={rating}
            note={note}
            label="How was this day?"
            subject="this day"
          />
        )}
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
