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

const DAY = { weekday: 'short', month: 'short', day: 'numeric' } as const

/**
 * "Tue, Jan 6, 9:05 AM", both parts in the browser's zone, where the calendar
 * draws the session. An all-day one is its date alone, the same in every zone.
 */
function whenLabel({ date, startAt }: EditedPlanSession, use24h: boolean): string {
  if (startAt === null) {
    return new Date(date).toLocaleDateString('en-US', { ...DAY, timeZone: 'UTC' })
  }
  return new Date(startAt).toLocaleString('en-US', {
    ...DAY,
    hour: 'numeric',
    minute: '2-digit',
    hourCycle: use24h ? 'h23' : 'h12',
  })
}

export const SAVE_ANYWAY_LABEL = 'Save anyway'

interface EditedPlansListProps {
  readonly sessions: readonly EditedPlanSession[]
  readonly use24h: boolean
}

/** The sessions whose edited plan a save would lose. Focusable so a long list scrolls from the keyboard. */
export function EditedPlansList({ sessions, use24h }: EditedPlansListProps): React.JSX.Element {
  return (
    <ul tabIndex={0} aria-label="Sessions" className="max-h-48 overflow-y-auto text-sm">
      {sessions.map((session) => (
        <li key={session.id} className="py-1 break-words">
          {`${session.title}, ${whenLabel(session, use24h)}`}
        </li>
      ))}
    </ul>
  )
}

export interface EditedPlansConfirm {
  /** True once the person chose to save and remove `sessions`. */
  readonly confirm: (sessions: readonly EditedPlanSession[]) => Promise<boolean>
  /** Call as the save starts, while the control that saved still has focus. */
  readonly remember: () => void
  readonly dialog: React.ReactNode
}

/**
 * The question a series save asks when it would remove sessions with an edited
 * plan (#1152), answered as a Promise. Any close other than "Save anyway"
 * (Cancel, Escape, a newer question, unmount) answers false, and focus returns
 * to what had it at `remember`. Escape is kept from the calendar, as in
 * `useFixedConfirm`. Times are on the 24-hour clock with `use24h`.
 */
export function useEditedPlansConfirm(use24h = false): EditedPlansConfirm {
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
          <AlertDialogTitle>Edited plans would be lost</AlertDialogTitle>
          <AlertDialogDescription>
            This change would lose the edited plan on these sessions.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <EditedPlansList sessions={sessions} use24h={use24h} />
        <AlertDialogFooter>
          <AlertDialogCancel className={BUTTON_CLASS}>Cancel</AlertDialogCancel>
          <AlertDialogAction className={BUTTON_CLASS} onClick={() => settle(true)}>
            {SAVE_ANYWAY_LABEL}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  return { confirm, remember, dialog }
}
