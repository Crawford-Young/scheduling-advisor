'use client'
import * as React from 'react'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Button,
  toast,
} from '@/lib/ui'

interface RecoveryCodesDialogProps {
  readonly codes: readonly string[]
  readonly onSaved: () => void
}

/**
 * New recovery codes, the one time they can be read. An alert dialog, so a
 * stray click outside does not lose them, and Escape is ignored for the same reason.
 */
export function RecoveryCodesDialog({
  codes,
  onSaved,
}: RecoveryCodesDialogProps): React.JSX.Element {
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(codes.join('\n'))
      toast.success('Recovery codes copied.')
    } catch {
      toast.error('Could not copy. Write the codes down instead.')
    }
  }

  return (
    <AlertDialog open>
      <AlertDialogContent
        className={DIALOG_GUTTER_CLASS}
        onEscapeKeyDown={(event) => event.preventDefault()}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Save your recovery codes</AlertDialogTitle>
          <AlertDialogDescription>
            Each one signs you in once if you lose your device. Keep them somewhere safe. You will
            not see them again.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <ul
          aria-label="Recovery codes"
          className="bg-muted text-foreground grid grid-cols-1 gap-x-4 gap-y-1 rounded-md p-4 text-center font-mono text-sm sm:grid-cols-2"
        >
          {codes.map((code) => (
            <li key={code}>{code}</li>
          ))}
        </ul>
        <AlertDialogFooter className="gap-2">
          <Button type="button" variant="outline" onClick={copy}>
            Copy codes
          </Button>
          <Button type="button" onClick={onSaved}>
            I saved them
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
