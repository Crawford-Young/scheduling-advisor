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
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { STAYS_PRIVATE_LINE } from '@/lib/stays-private-line'
import { useBackCloses } from '@/lib/use-back-closes'

/**
 * "This event", "Every <Weekday>" (this one and the series' upcoming events on
 * its weekday) or "All in series" (this one and the series' upcoming events).
 */
export type SeriesScope = 'one' | 'day' | 'all'

export interface SeriesScopeContext {
  /** The occurrence's title, as the calendar shows it. */
  readonly title: string
  /** A drag or resize ('move'), or an edit-dialog save ('edit'). */
  readonly action: 'move' | 'edit'
  /**
   * The occurrence's weekday in full ("Monday"), given only when its series has
   * per-day variants; it adds the "Every <Weekday>" choice.
   */
  readonly weekday?: string
  /**
   * The save shares more than the series does now; the dialog then adds that
   * the sessions the person made more private stay that way (`STAYS_PRIVATE_LINE`).
   */
  readonly loosens?: boolean
}

export interface SeriesScopeAsk {
  /** Resolves the person's choice, or null for any close without one. */
  readonly ask: (ctx: SeriesScopeContext) => Promise<SeriesScope | null>
  /** The dialog; render it once, outside anything a selection change unmounts. */
  readonly dialog: React.ReactNode
}

// Phone-sized hit area (44px) on every button.
const BUTTON_CLASS = 'h-11'

function question({ title, action, weekday }: SeriesScopeContext): string {
  const onDay = weekday === undefined ? '' : `, this one and every upcoming one on a ${weekday}`
  const toDay = weekday === undefined ? '' : `, to this one and every upcoming one on a ${weekday}`
  return action === 'move'
    ? `Move only this "${title}"${onDay}, or this one and every upcoming one in its series?`
    : `Save the changes to only this "${title}"${toDay}, or to this one and every upcoming one in its series?`
}

/**
 * "This event / All in series" (cybond-specs#26 part 2), asked when a change
 * lands on one occurrence of a series; a series with per-day variants adds
 * "Every <Weekday>" between them (cybond-specs#46). Modelled on
 * `useFixedConfirm`: one AlertDialog whose answer is a Promise. Any close other than the choices
 * (Cancel, Escape, a newer question, unmount) answers null. Escape is kept
 * from the calendar, so declining never also clears a selection.
 */
export function useSeriesScope(): SeriesScopeAsk {
  const [open, setOpen] = React.useState(false)
  // Kept after close so the text does not blank out during the exit animation.
  const [asked, setAsked] = React.useState<SeriesScopeContext | null>(null)
  const resolveRef = React.useRef<((answer: SeriesScope | null) => void) | null>(null)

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
      setOpen(true)
    })
  }, [])

  React.useEffect(() => () => resolveRef.current?.(null), [])

  // The browser's Back answers as Cancel does (#799).
  useBackCloses(open, () => settle(null))

  const dialog = (
    <AlertDialog open={open} onOpenChange={(next) => !next && settle(null)}>
      <AlertDialogContent
        className={DIALOG_GUTTER_CLASS}
        onEscapeKeyDown={(e) => {
          e.preventDefault()
          settle(null)
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>This event repeats</AlertDialogTitle>
          <AlertDialogDescription>
            {asked === null ? '' : question(asked)}
            {asked?.loosens === true && <span className="block">{STAYS_PRIVATE_LINE}</span>}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={BUTTON_CLASS}>Cancel</AlertDialogCancel>
          <AlertDialogAction className={BUTTON_CLASS} onClick={() => settle('one')}>
            This event
          </AlertDialogAction>
          {asked?.weekday !== undefined && (
            <AlertDialogAction className={BUTTON_CLASS} onClick={() => settle('day')}>
              Every {asked.weekday}
            </AlertDialogAction>
          )}
          <AlertDialogAction className={BUTTON_CLASS} onClick={() => settle('all')}>
            All in series
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  return { ask, dialog }
}
