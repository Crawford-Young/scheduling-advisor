'use client'
import * as React from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/lib/ui'
import {
  UpcomingSharingChoice,
  UpcomingSharingSpace,
  useUpcomingSharing,
} from '@/components/forms/upcoming-sharing'
import { UNCOUNTED_LINE } from '@/lib/upcoming-sharing-line'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { cn } from '@/lib/utils'
import { useBackCloses } from '@/lib/use-back-closes'
import type { ScopeSharing } from './scope-sharing'

/**
 * "This event", "Every <Weekday>, <time>" (this one and the series' upcoming
 * events on its weekday at its time of the day) or "All in series" (this one and
 * the series' upcoming events), which is 'allShared' when the upcoming events
 * are to be opened with it.
 */
export type SeriesScope = 'one' | 'day' | 'all' | 'allShared'

/** The one time of a weekday an occurrence stands for, in words. */
export interface ScopeWeekday {
  /** The weekday in full: "Monday". */
  readonly name: string
  /** When the series runs then, on the person's own clock: "07:00" or "7:00 AM". */
  readonly time: string
}

export interface SeriesScopeContext {
  /** The occurrence's title, as the calendar shows it. */
  readonly title: string
  /** A drag or resize ('move'), or an edit-dialog save ('edit'). */
  readonly action: 'move' | 'edit'
  /**
   * The occurrence's weekday and time of the day, given only when its series has
   * per-day variants or several times a day; it adds the "Every <Weekday>,
   * <time>" choice.
   */
  readonly weekday?: ScopeWeekday
  /**
   * What the save opens in the whole series, when it opens anything; the dialog
   * then asks what "All in series" does with the upcoming sessions.
   */
  readonly sharing?: ScopeSharing
}

export interface SeriesScopeAsk {
  /** Resolves the person's choice, or null for any close without one. */
  readonly ask: (ctx: SeriesScopeContext) => Promise<SeriesScope | null>
  /** The question is up: the change it asks about is not stored yet. */
  readonly asking: boolean
  /** The dialog; render it once, outside anything a selection change unmounts. */
  readonly dialog: React.ReactNode
}

// Phone-sized hit area (44px) on every button.
const BUTTON_CLASS = 'h-11'

// "Every <Weekday>, <time>" makes four choices, too wide for the library's dialog in one row.
const FOUR_CHOICES_CLASS = 'sm:max-w-[min(42rem,calc(100vw-2rem))]'

// A gap in both directions: stacked buttons do not touch, and a row too wide for the dialog wraps.
const FOOTER_CLASS = 'gap-2 sm:flex-wrap sm:space-x-0'

function question({ title, action, weekday }: SeriesScopeContext): string {
  const upcoming =
    weekday === undefined
      ? ''
      : `this one and every upcoming one on a ${weekday.name} at ${weekday.time}`
  const onDay = weekday === undefined ? '' : `, ${upcoming}`
  const toDay = weekday === undefined ? '' : `, to ${upcoming}`
  return action === 'move'
    ? `Move only this "${title}"${onDay}, or this one and every upcoming one in its series?`
    : `Save the changes to only this "${title}"${toDay}, or to this one and every upcoming one in its series?`
}

/** The question about the upcoming sessions, said of the one button it is about. */
function aboutAll(sharingQuestion: string): string {
  return `With All in series, ${sharingQuestion.replace(/^A/, 'a')}`
}

/**
 * "This event / All in series" (cybond-specs#26 part 2), asked when a change
 * lands on one occurrence of a series; a series with per-day variants or
 * several times a day adds "Every <Weekday>, <time>" between them
 * (cybond-specs#46, #58). Modelled on `useFixedConfirm`: one AlertDialog whose
 * answer is a Promise. Any close other than the choices (Cancel, Escape, a
 * newer question, unmount) answers null. Escape is kept from the calendar, so
 * declining never also clears a selection.
 */
export function useSeriesScope(onCloseAutoFocus?: () => void): SeriesScopeAsk {
  const [open, setOpen] = React.useState(false)
  // Kept after close so the text does not blank out during the exit animation.
  const [asked, setAsked] = React.useState<SeriesScopeContext | null>(null)
  const [turn, setTurn] = React.useState(0)
  const resolveRef = React.useRef<((answer: SeriesScope | null) => void) | null>(null)
  const sharingId = React.useId()
  const sharing = useUpcomingSharing(asked?.sharing ?? null, turn)

  const settle = React.useCallback((answer: SeriesScope | null): void => {
    const resolve = resolveRef.current
    resolveRef.current = null
    setOpen(false)
    resolve?.(answer)
  }, [])

  const ask = React.useCallback((ctx: SeriesScopeContext): Promise<SeriesScope | null> => {
    resolveRef.current?.(null)
    return new Promise<SeriesScope | null>((resolve) => {
      resolveRef.current = resolve
      setAsked(ctx)
      setTurn((last) => last + 1)
      setOpen(true)
    })
  }, [])

  React.useEffect(() => () => resolveRef.current?.(null), [])

  // The browser's Back answers as Cancel does (#799).
  useBackCloses(open, () => settle(null))

  const dialog = (
    <AlertDialog open={open} onOpenChange={(next) => !next && settle(null)}>
      <AlertDialogContent
        className={cn(DIALOG_GUTTER_CLASS, asked?.weekday !== undefined && FOUR_CHOICES_CLASS)}
        onCloseAutoFocus={(e) => {
          if (onCloseAutoFocus === undefined) return
          e.preventDefault()
          onCloseAutoFocus()
        }}
        onEscapeKeyDown={(e) => {
          e.preventDefault()
          settle(null)
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>This event repeats</AlertDialogTitle>
          <AlertDialogDescription>
            {asked === null ? '' : question(asked)}
            {sharing.question !== null && (
              <span id={sharingId} className="text-foreground mt-3 block">
                {aboutAll(sharing.question)}
              </span>
            )}
            {sharing.awaited !== null && (
              // In the room of the question, so that the buttons stay where they are when it comes.
              <span className="mt-3 grid *:col-start-1 *:row-start-1">
                <span>{UNCOUNTED_LINE}</span>
                <span aria-hidden="true" className="invisible">
                  {aboutAll(sharing.awaited)}
                </span>
              </span>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <UpcomingSharingChoice
          sharing={sharing}
          labelledBy={sharingId}
          includesThis={asked?.sharing?.includesThis}
        />
        <UpcomingSharingSpace sharing={sharing} />
        <AlertDialogFooter className={FOOTER_CLASS}>
          <AlertDialogCancel className={BUTTON_CLASS}>Cancel</AlertDialogCancel>
          <AlertDialogAction className={BUTTON_CLASS} onClick={() => settle('one')}>
            This event
          </AlertDialogAction>
          {asked?.weekday !== undefined && (
            <AlertDialogAction className={BUTTON_CLASS} onClick={() => settle('day')}>
              {`Every ${asked.weekday.name}, ${asked.weekday.time}`}
            </AlertDialogAction>
          )}
          <AlertDialogAction
            className={BUTTON_CLASS}
            onClick={() => settle(sharing.answer === 'share' ? 'allShared' : 'all')}
          >
            All in series
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  return { ask, asking: open, dialog }
}
