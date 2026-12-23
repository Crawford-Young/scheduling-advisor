'use client'
import { useCallback, useEffect, useRef, useState } from 'react'
import { noticeActionError } from '@/lib/action-error-notice'
import { focusMain } from '@/lib/focus-main'
import { Button, toast } from '@/lib/ui'
import { cancelMyReset, fetchMyReset } from '@/server/actions/mfa-reset'
import { useSecurityChange } from './use-security-change'

type Reset = NonNullable<Awaited<ReturnType<typeof fetchMyReset>>>

/** A return to the window fires a focus and a visibility change together: they fetch once. */
const REFETCH_DEDUPE_MS = 1_000

const at = (instant: string): string =>
  new Date(instant).toLocaleString('en-US', {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  })

/**
 * On every page of a signed-in device while a reset of the second step runs
 * against its account (docs/agents/mfa.md): what is happening, and the way to
 * stop it. Read once per load and on every return to the window.
 */
export function ResetNotice(): React.JSX.Element | null {
  const [reset, setReset] = useState<Reset | null>(null)
  const { busy, change, anchor } = useSecurityChange()
  const latestRequest = useRef(0)
  const lastStarted = useRef(0)
  const section = useRef<HTMLElement>(null)

  const refresh = useCallback((): void => {
    const request = ++latestRequest.current
    lastStarted.current = Date.now()
    // After a failure, what is on screen stays: a failed read is no sign that it ended.
    fetchMyReset().then((next) => {
      if (request !== latestRequest.current) return
      if (next === null && section.current?.contains(document.activeElement)) focusMain()
      setReset(next)
    }, noticeActionError)
  }, [])

  useEffect(() => {
    function onReturn(): void {
      const recent = Date.now() - lastStarted.current < REFETCH_DEDUPE_MS
      if (document.visibilityState === 'visible' && !recent) refresh()
    }
    refresh()
    window.addEventListener('focus', onReturn)
    document.addEventListener('visibilitychange', onReturn)
    return () => {
      window.removeEventListener('focus', onReturn)
      document.removeEventListener('visibilitychange', onReturn)
    }
  }, [refresh])

  function cancel(): void {
    change(
      cancelMyReset,
      () => {
        // An answer still on its way was read before this.
        latestRequest.current += 1
        setReset(null)
        focusMain()
        toast.success('The reset is cancelled.')
      },
      (error) => {
        toast.error(error)
        // It may be over, or no longer be this device's to cancel.
        refresh()
      },
    )
  }

  if (reset === null) return null
  const ready = new Date(reset.readyAt) <= new Date()

  return (
    <section
      ref={section}
      aria-label="Security warning"
      className="border-border bg-muted flex shrink-0 flex-col gap-2 border-b px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4"
    >
      <p role="alert" className="text-foreground text-sm">
        <strong className="text-warning-text">Someone is resetting your second step.</strong>{' '}
        {ready
          ? 'They can finish it now with a code from your email.'
          : `They can finish it from ${at(reset.readyAt)}.`}{' '}
        {reset.cancelHere
          ? 'If it is not you, cancel it.'
          : 'If it is not you, cancel it with the link in the email we sent you, or sign out and in again with your second step.'}
      </p>
      {reset.cancelHere && (
        <Button
          ref={anchor}
          type="button"
          variant="outline"
          className="min-h-11 shrink-0"
          disabled={busy}
          onClick={cancel}
        >
          Cancel the reset
        </Button>
      )}
    </section>
  )
}
