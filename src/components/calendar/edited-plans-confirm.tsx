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
import type { EditedPlanSession } from '@/lib/edited-plans'
import { useReturnFocus } from '@/lib/use-return-focus'

// Phone-sized hit area (44px) on both buttons.
const BUTTON_CLASS = 'h-11'

/** "Tue, Jan 6" for a calendar date `YYYY-MM-DD`, the same in every zone. */
const DATE_FORMAT = new Intl.DateTimeFormat('en-US', {
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
})

export interface EditedPlansConfirm {
  /** True once the person chose to save and remove `sessions`. */
  readonly confirm: (sessions: readonly EditedPlanSession[]) => Promise<boolean>
  /** Call as the save starts, while the control that saved still has focus. */
  readonly remember: () => void
  readonly dialog: React.ReactNode
}

/**
 * The question a series save asks when it would remove sessions with an edited
 * plan (#1152), answered as a Promise. Any close other than "Save and remove"
 * (Cancel, Escape, a newer question, unmount) answers false, and focus returns
 * to what had it at `remember`. Escape is kept from the calendar, as in
 * `useFixedConfirm`.
 */
export function useEditedPlansConfirm(): EditedPlansConfirm {
  const [open, setOpen] = React.useState(false)
  // Kept after close so the list does not blank out during the exit animation.
  const [sessions, setSessions] = React.useState<readonly EditedPlanSession[]>([])
  const resolveRef = React.useRef<((ok: boolean) => void) | null>(null)
  const { remember, onCloseAutoFocus } = useReturnFocus()

  const settle = React.useCallback((ok: boolean): void => {
    const resolve = resolveRef.current
    resolveRef.current = null
    setOpen(false)
    resolve?.(ok)
  }, [])

  const confirm = React.useCallback((asked: readonly EditedPlanSession[]): Promise<boolean> => {
    resolveRef.current?.(false)
    return new Promise<boolean>((resolve) => {
      resolveRef.current = resolve
      setSessions(asked)
      setOpen(true)
    })
  }, [])

  React.useEffect(() => () => resolveRef.current?.(false), [])

  const dialog = (
    <AlertDialog open={open} onOpenChange={(next) => !next && settle(false)}>
      <AlertDialogContent
        className={DIALOG_GUTTER_CLASS}
        onCloseAutoFocus={onCloseAutoFocus}
        onEscapeKeyDown={(e) => {
          e.preventDefault()
          settle(false)
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Sessions with an edited plan</AlertDialogTitle>
          <AlertDialogDescription>
            This change takes these sessions off the schedule, and their edited plans go with them.
          </AlertDialogDescription>
        </AlertDialogHeader>
        {/* Focusable so a long list scrolls from the keyboard. */}
        <ul tabIndex={0} aria-label="Sessions" className="max-h-48 overflow-y-auto text-sm">
          {sessions.map(({ id, title, date }) => (
            <li key={id} className="py-1 break-words">
              {`${title}, ${DATE_FORMAT.format(new Date(date))}`}
            </li>
          ))}
        </ul>
        <AlertDialogFooter>
          <AlertDialogCancel className={BUTTON_CLASS}>Cancel</AlertDialogCancel>
          <AlertDialogAction className={BUTTON_CLASS} onClick={() => settle(true)}>
            Save and remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  return { confirm, remember, dialog }
}
