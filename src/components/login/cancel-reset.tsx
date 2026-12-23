'use client'
import { useId, useState } from 'react'
import { focusOnMount } from '@/lib/focus-main'
import { DEFAULT_LOGIN_REDIRECT } from '@/lib/login-callback'
import { Button } from '@/lib/ui'
import { cancelResetByLink } from '@/server/actions/mfa-reset'
import { useStep } from './use-sign-in-step'

/**
 * Cancels the reset an emailed link names. The secret sits after the `#`,
 * which a browser sends to no server, and goes in a POST body on a press:
 * a mail scanner opening the link cancels nothing.
 */
export function CancelReset(): React.JSX.Element {
  const { busy, error, attempt } = useStep()
  const [cancelled, setCancelled] = useState(false)
  const outcomeId = useId()

  if (cancelled) {
    return (
      <div className="flex w-full flex-col gap-4">
        <p id={outcomeId} className="text-foreground text-sm leading-relaxed">
          The reset is cancelled. Nothing about your account has changed. If you did not ask for it,
          change the password of the Google account or email inbox you sign in with.
        </p>
        <Button asChild variant="outline" className="min-h-11 w-full">
          <a href={DEFAULT_LOGIN_REDIRECT} ref={focusOnMount} aria-describedby={outcomeId}>
            Open Cybond
          </a>
        </Button>
      </div>
    )
  }

  return (
    <div className="flex w-full flex-col gap-4">
      <Button
        type="button"
        className="min-h-11 w-full"
        disabled={busy}
        onClick={() =>
          attempt(
            () => cancelResetByLink(window.location.hash.slice(1)),
            () => setCancelled(true),
          )
        }
      >
        Cancel the reset
      </Button>
      {error !== null && (
        <p role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}
    </div>
  )
}
