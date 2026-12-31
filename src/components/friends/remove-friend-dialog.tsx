'use client'
import * as React from 'react'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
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

interface RemoveFriendDialogProps {
  readonly open: boolean
  readonly onOpenChange: (open: boolean) => void
  readonly title: string
  readonly onConfirm: () => void
  /** Puts focus back: there is no Radix trigger for the dialog to return to. */
  readonly onReturnFocus: () => void
}

/** The question asked before a friendship is removed. */
export function RemoveFriendDialog({
  open,
  onOpenChange,
  title,
  onConfirm,
  onReturnFocus,
}: RemoveFriendDialogProps): React.JSX.Element {
  function handleCloseAutoFocus(event: Event): void {
    event.preventDefault()
    onReturnFocus()
  }

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className={DIALOG_GUTTER_CLASS} onCloseAutoFocus={handleCloseAutoFocus}>
        <AlertDialogHeader>
          <AlertDialogTitle className="wrap-anywhere">{title}</AlertDialogTitle>
          <AlertDialogDescription>
            You will no longer see what you each share with friends. You can send a new request
            later.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>Remove friend</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
