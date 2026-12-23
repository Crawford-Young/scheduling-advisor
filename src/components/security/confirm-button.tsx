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
  AlertDialogTrigger,
  Button,
} from '@/lib/ui'

interface ConfirmButtonProps {
  /** On the button, and again on the one that goes ahead. */
  readonly action: string
  /** Names what the button acts on, where several share a word. */
  readonly label?: string
  readonly title: string
  readonly description: string
  readonly disabled: boolean
  readonly onConfirm: () => void
}

/** A button that asks before it acts. */
export function ConfirmButton({
  action,
  label,
  title,
  description,
  disabled,
  onConfirm,
}: ConfirmButtonProps): React.JSX.Element {
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={disabled}
          aria-label={label}
        >
          {action}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className={DIALOG_GUTTER_CLASS}>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm}>{action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
