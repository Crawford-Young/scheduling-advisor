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
  type LockedChangeContext,
} from '@/lib/ui'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import { useReturnFocus } from '@/lib/use-return-focus'

type FixedAction = LockedChangeContext['action']

const VERB: Readonly<Record<FixedAction, string>> = {
  move: 'Move',
  delete: 'Delete',
  edit: 'Edit',
}

// Phone-sized hit area (44px) on both buttons.
const BUTTON_CLASS = 'h-11'

/**
 * "Move "Work" anyway?" / "Move 2 fixed events anyway?" when only the fixed
 * events are at stake; "Delete 3 events, including fixed "Work"?" when the
 * action also covers events that are not fixed (`total` above the fixed count).
 */
function question({ action, events, total }: FixedConfirmContext): string {
  const verb = VERB[action]
  const only = events.length === 1 ? events[0] : undefined
  const fixed = only === undefined ? null : `"${only.title}"`
  if (total !== undefined && total > events.length) {
    const which = fixed === null ? `${events.length} fixed events` : `fixed ${fixed}`
    return `${verb} ${total} events, including ${which}?`
  }
  return fixed === null
    ? `${verb} ${events.length} fixed events anyway?`
    : `${verb} ${fixed} anyway?`
}

/** The library's question, plus how many events the action covers in all. */
export interface FixedConfirmContext extends LockedChangeContext {
  /**
   * Every event the action changes, fixed or not: the selection toolbar's bulk
   * actions cover the whole selection, so a mixed one says so. Absent (the
   * library's own question) means only `events` are at stake.
   */
  readonly total?: number
}

export interface FixedConfirm {
  /** The calendar's `confirmLockedChange`: true once the person chose "… anyway". */
  readonly confirm: (ctx: FixedConfirmContext) => Promise<boolean>
  /** The dialog; render it once, outside anything a selection change unmounts. */
  readonly dialog: React.ReactNode
}

/**
 * The fixed-event confirmation (cybond-specs#19, fixed events from #9): "This
 * is a fixed event. Move/Delete/Edit anyway?" as one AlertDialog whose answer
 * is a Promise, so it plugs straight into the library's `confirmLockedChange`
 * and the selection toolbar can await it too. Any close other than the
 * "… anyway" button (Cancel, Escape, a newer question, unmount) answers false.
 * Escape is kept from the calendar, so declining never also clears a selection.
 *
 * Shared by every surface that asks about a fixed event: the calendar, its
 * selection toolbar and series scope, and the Events page's delete. The dialog
 * has no Trigger, so on close focus returns to whatever had it when `confirm`
 * was called (#258); once that is gone, `onOpenerGone` chooses.
 */
export function useFixedConfirm(onOpenerGone?: () => void): FixedConfirm {
  const [open, setOpen] = React.useState(false)
  // Kept after close so the text does not blank out during the exit animation.
  const [asked, setAsked] = React.useState<FixedConfirmContext | null>(null)
  const resolveRef = React.useRef<((ok: boolean) => void) | null>(null)
  const { remember, onCloseAutoFocus } = useReturnFocus()

  const settle = React.useCallback((ok: boolean): void => {
    const resolve = resolveRef.current
    resolveRef.current = null
    setOpen(false)
    resolve?.(ok)
  }, [])

  const confirm = React.useCallback(
    (ctx: FixedConfirmContext): Promise<boolean> => {
      // A newer question replaces an open one: keep the first opener, since
      // focus now sits inside the dialog.
      if (resolveRef.current === null) remember()
      resolveRef.current?.(false)
      return new Promise<boolean>((resolve) => {
        resolveRef.current = resolve
        setAsked(ctx)
        setOpen(true)
      })
    },
    [remember],
  )

  React.useEffect(() => () => resolveRef.current?.(false), [])

  const single = (asked?.events.length ?? 0) === 1
  const verb = VERB[asked?.action ?? 'move']
  const dialog = (
    <AlertDialog open={open} onOpenChange={(next) => !next && settle(false)}>
      <AlertDialogContent
        className={DIALOG_GUTTER_CLASS}
        onCloseAutoFocus={(e) => {
          onCloseAutoFocus(e)
          if (e.defaultPrevented || onOpenerGone === undefined) return
          e.preventDefault()
          onOpenerGone()
        }}
        onEscapeKeyDown={(e) => {
          e.preventDefault()
          settle(false)
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {single ? 'This is a fixed event' : 'These are fixed events'}
          </AlertDialogTitle>
          <AlertDialogDescription>{asked === null ? '' : question(asked)}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={BUTTON_CLASS}>Cancel</AlertDialogCancel>
          <AlertDialogAction className={BUTTON_CLASS} onClick={() => settle(true)}>
            {`${verb} anyway`}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  return { confirm, dialog }
}
