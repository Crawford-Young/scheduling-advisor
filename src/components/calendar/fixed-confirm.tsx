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

type FixedAction = LockedChangeContext['action']

const VERB: Readonly<Record<FixedAction, string>> = {
  move: 'Move',
  delete: 'Delete',
  edit: 'Edit',
}

export interface FixedConfirm {
  /** The calendar's `confirmLockedChange`: true once the person chose "… anyway". */
  readonly confirm: (ctx: LockedChangeContext) => Promise<boolean>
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
 */
export function useFixedConfirm(): FixedConfirm {
  const [open, setOpen] = React.useState(false)
  // Kept after close so the text does not blank out during the exit animation.
  const [asked, setAsked] = React.useState<LockedChangeContext | null>(null)
  const resolveRef = React.useRef<((ok: boolean) => void) | null>(null)

  const settle = React.useCallback((ok: boolean): void => {
    const resolve = resolveRef.current
    resolveRef.current = null
    setOpen(false)
    resolve?.(ok)
  }, [])

  const confirm = React.useCallback((ctx: LockedChangeContext): Promise<boolean> => {
    resolveRef.current?.(false)
    return new Promise<boolean>((resolve) => {
      resolveRef.current = resolve
      setAsked(ctx)
      setOpen(true)
    })
  }, [])

  React.useEffect(() => () => resolveRef.current?.(false), [])

  const verb = VERB[asked?.action ?? 'move']
  const count = asked?.events.length ?? 0
  const single = count === 1
  const dialog = (
    <AlertDialog open={open} onOpenChange={(next) => !next && settle(false)}>
      <AlertDialogContent
        className={DIALOG_GUTTER_CLASS}
        onEscapeKeyDown={(e) => {
          e.preventDefault()
          settle(false)
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>
            {single ? 'This is a fixed event' : 'These are fixed events'}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {single
              ? `${verb} "${asked?.events[0]?.title ?? ''}" anyway?`
              : `${verb} ${count} fixed events anyway?`}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => settle(true)}>{`${verb} anyway`}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )

  return { confirm, dialog }
}
