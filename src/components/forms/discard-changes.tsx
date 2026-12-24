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
import { useBackCloses } from '@/lib/use-back-closes'
import { useReturnFocus } from '@/lib/use-return-focus'

// Phone-sized hit area (44px) on both buttons.
const BUTTON_CLASS = 'h-11'

export interface DiscardOnBackOptions {
  /** The form is open. */
  readonly open: boolean
  /** The form holds something that closing it would lose. */
  readonly changed: boolean
  readonly onClose: () => void
}

/**
 * The browser's Back on an open form (#799): an unchanged one closes, a changed
 * one asks "Discard your changes?" first. Escape or a second Back on the
 * question keeps editing, with focus back in the field it was in. Returns the
 * question; render it anywhere in the form's tree, it opens in a portal.
 */
export function useDiscardOnBack({
  open,
  changed,
  onClose,
}: DiscardOnBackOptions): React.JSX.Element {
  const [asking, setAsking] = React.useState(false)
  const { remember, onCloseAutoFocus } = useReturnFocus()

  useBackCloses(open, () => {
    if (asking) setAsking(false)
    else if (changed) {
      remember()
      setAsking(true)
    } else onClose()
  })

  return (
    <AlertDialog open={open && asking} onOpenChange={setAsking}>
      <AlertDialogContent className={DIALOG_GUTTER_CLASS} onCloseAutoFocus={onCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle>Discard your changes?</AlertDialogTitle>
          <AlertDialogDescription>What you changed here is not saved yet.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={BUTTON_CLASS}>Keep editing</AlertDialogCancel>
          <AlertDialogAction className={BUTTON_CLASS} onClick={onClose}>
            Discard
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
