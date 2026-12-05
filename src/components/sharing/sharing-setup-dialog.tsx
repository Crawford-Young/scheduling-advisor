'use client'

import * as React from 'react'
import { useState, useTransition } from 'react'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/lib/ui'
import { useSplash } from '@/components/splash/splash-provider'
import { answerSharingSetup } from '@/server/actions/sharing-setup'

const ERROR_TEXT = "Couldn't save your answer. Try again."

/** A failed answer: its counter keys the alert text node, so a repeat is announced again. */
interface SetupError {
  readonly id: number
}

function SharingSetupContent({ onClose }: { readonly onClose: () => void }): React.JSX.Element {
  const [error, setError] = useState<SetupError | null>(null)
  const [isPending, startTransition] = useTransition()

  function answer(accept: boolean): void {
    if (isPending) return
    startTransition(async () => {
      // A thrown action (network) reads as a failed answer, never a crash.
      const result = await answerSharingSetup({ accept }).catch(() => null)
      if (result !== null && 'data' in result) {
        onClose()
        return
      }
      setError((current) => ({ id: (current?.id ?? 0) + 1 }))
    })
  }

  return (
    // Escape and an outside click close it unanswered: it shows again next visit.
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Share with friends?</DialogTitle>
          <DialogDescription>
            Show your events and their details to friends. You can change this any time in Settings.
          </DialogDescription>
        </DialogHeader>
        {/* Always mounted so it is a live region before text arrives. */}
        <p role="alert" className="text-destructive-text text-sm empty:hidden">
          {error !== null && <span key={error.id}>{ERROR_TEXT}</span>}
        </p>
        <DialogFooter className="gap-2">
          {/* aria-disabled, not disabled, while saving: a disabled button drops focus. */}
          <Button
            type="button"
            variant="outline"
            aria-disabled={isPending}
            onClick={() => answer(false)}
          >
            Keep private
          </Button>
          <Button type="button" aria-disabled={isPending} onClick={() => answer(true)}>
            Share with friends
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/**
 * The one-time sharing setup step (cybond-specs#8). The `(app)` layout mounts
 * it only while the session user's `sharingSetupAt` is null (server truth).
 * It waits until the splash is settled and gone, so it never opens under it;
 * an answer stamps `sharingSetupAt` server-side, and the revalidated layout
 * stops mounting it. The content is mounted only while open, so a later open
 * (the next visit) never shows a stale error.
 */
export function SharingSetupDialog(): React.JSX.Element | null {
  const { splashActive, splashSettled } = useSplash()
  const [closed, setClosed] = useState(false)
  if (!splashSettled || splashActive || closed) return null
  return <SharingSetupContent onClose={() => setClosed(true)} />
}
