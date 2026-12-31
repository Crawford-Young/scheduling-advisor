'use client'

import * as React from 'react'
import { useState, useSyncExternalStore, useTransition } from 'react'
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
import { answerSharingSetup, type SharingSetupErrorCode } from '@/server/actions/sharing-setup'
import { isChatOpen, isChatOpenOnServer, subscribeToChatOpen } from '@/lib/chat/chat-open'
import { NOTICED, noticeElse } from '@/lib/action-error-notice'
import { focusInPlace, focusMain } from '@/lib/focus-in-place'

const ERROR_TEXT = "Couldn't save your answer. Try again."
const RATE_LIMITED_TEXT = 'Too many requests. Wait a moment and try again.'
const SIGNED_OUT_TEXT = 'You are signed out. Sign in again to answer.'

/** A failed answer: its counter keys the alert text node, so a repeat is announced again. */
interface SetupError {
  readonly id: number
  readonly text: string
}

function errorText(result: { readonly code: SharingSetupErrorCode } | null): string {
  switch (result?.code) {
    case 'rate_limited':
      return RATE_LIMITED_TEXT
    case 'unauthorized':
      return SIGNED_OUT_TEXT
    default:
      return ERROR_TEXT
  }
}

function SharingSetupContent({ onClose }: { readonly onClose: () => void }): React.JSX.Element {
  const [error, setError] = useState<SetupError | null>(null)
  // Set by a failure or by the update notice: either way "Not now" is offered.
  const [failed, setFailed] = useState(false)
  const [isPending, startTransition] = useTransition()

  // Read as the step mounts, before the dialog takes focus.
  const [before] = useState(() => document.activeElement)

  // Nothing opens this dialog, so Radix has nowhere to send focus back to.
  function returnFocus(event: Event): void {
    event.preventDefault()
    // Chat opened over this step: focus is in its composer now.
    if (isChatOpen()) return
    // The page itself, or the main content it was parked on, is not a control to return to.
    const control = before !== document.body && before?.tagName !== 'MAIN'
    if (control && before instanceof HTMLElement && before.isConnected) focusInPlace(before)
    else focusMain()
  }

  function answer(accept: boolean): void {
    if (isPending) return
    startTransition(async () => {
      // A thrown action (network) reads as a failed answer, never a crash; one from an
      // older build shows only the reload notice, with "Not now" still offered.
      const result = await answerSharingSetup({ accept }).catch(noticeElse(null))
      if (result === NOTICED) {
        setFailed(true)
        return
      }
      if (result !== null && 'data' in result) {
        onClose()
        return
      }
      const text = errorText(result)
      setFailed(true)
      setError((current) => ({ id: (current?.id ?? 0) + 1, text }))
    })
  }

  return (
    // Escape and an outside click close it unanswered: it shows again next visit.
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent onCloseAutoFocus={returnFocus}>
        <DialogHeader>
          <DialogTitle>Share with friends?</DialogTitle>
          <DialogDescription>
            New events and habits you make start shared with friends, details included. Ones already
            made stay as they are, copies and later weeks of them too, and imported calendars stay
            private. You can change this any time in Settings.
          </DialogDescription>
        </DialogHeader>
        {/* Always mounted so it is a live region before text arrives. */}
        <p role="alert" className="text-destructive-text text-sm empty:hidden">
          {error !== null && <span key={error.id}>{error.text}</span>}
        </p>
        <DialogFooter className="gap-2">
          {/* After a failure the user is never trapped: close it unanswered, it shows next visit. */}
          {failed && (
            <Button type="button" variant="ghost" onClick={onClose}>
              Not now
            </Button>
          )}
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
 * It waits until the splash is settled and gone, so it never opens under it,
 * and while the chat popup is open, so it never covers that non-modal chat
 * (the first run's "Ask Cy" ends by opening it); an answer stamps
 * `sharingSetupAt` server-side, and the revalidated layout stops mounting it.
 * The content is mounted only while open, so a later open (the next visit, or
 * after the chat closes) never shows a stale error.
 */
export function SharingSetupDialog(): React.JSX.Element | null {
  const { splashActive, splashSettled } = useSplash()
  const chatOpen = useSyncExternalStore(subscribeToChatOpen, isChatOpen, isChatOpenOnServer)
  const [closed, setClosed] = useState(false)
  if (!splashSettled || splashActive || chatOpen || closed) return null
  return <SharingSetupContent onClose={() => setClosed(true)} />
}
