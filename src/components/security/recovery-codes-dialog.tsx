'use client'
import * as React from 'react'
import { useEffect, useRef, useState } from 'react'
import { noticeActionError } from '@/lib/action-error-notice'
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
import { markCodesSaved } from '@/server/actions/security'

interface RecoveryCodesDialogProps {
  readonly codes: readonly string[]
  readonly onClose: () => void
  /** Where focus goes once it has closed. */
  readonly returnFocus: () => void
}

const REPLACED = 'These codes were replaced since. Make new ones and save those.'

/** Asks before the page goes: the codes cannot be shown again. */
function askFirst(event: BeforeUnloadEvent): void {
  event.preventDefault()
}

/**
 * New recovery codes, the one time they can be read. An alert dialog, so a
 * stray click outside does not lose them, and Escape is ignored for the same
 * reason. "I saved them" is kept with the codes: until then Settings says they
 * may not be saved. It closes even when that cannot be stored, and the warning stays.
 */
export function RecoveryCodesDialog({
  codes,
  onClose,
  returnFocus,
}: RecoveryCodesDialogProps): React.JSX.Element {
  const [saving, setSaving] = useState(false)
  const copyButton = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    window.addEventListener('beforeunload', askFirst)
    return () => window.removeEventListener('beforeunload', askFirst)
  }, [])

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(codes.join('\n'))
      toast.success('Recovery codes copied.')
    } catch {
      toast.error('Could not copy. Write the codes down instead.')
    }
  }

  async function saved(): Promise<void> {
    setSaving(true)
    try {
      const result = await markCodesSaved(codes[0])
      if ('error' in result) toast.error(result.error)
      else if (!result.saved) toast.error(REPLACED)
    } catch (error) {
      noticeActionError(error)
    }
    onClose()
  }

  return (
    <AlertDialog open>
      <AlertDialogContent
        className={DIALOG_GUTTER_CLASS}
        onEscapeKeyDown={(event) => event.preventDefault()}
        // Never "I saved them": a second press of Enter would close it unread.
        onOpenAutoFocus={(event) => {
          event.preventDefault()
          copyButton.current?.focus()
        }}
        onCloseAutoFocus={returnFocus}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Save your recovery codes</AlertDialogTitle>
          <AlertDialogDescription>
            If you lose your device, sign in with Google and use one of these instead of your
            passkey or app. Each works once. You will not see them again.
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
          <Button
            ref={copyButton}
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={copy}
          >
            Copy codes
          </Button>
          <Button type="button" className="min-h-11" disabled={saving} onClick={saved}>
            I saved them
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
