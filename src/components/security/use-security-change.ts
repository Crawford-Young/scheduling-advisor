'use client'
import { unstable_rethrow } from 'next/navigation'
import { useCallback, useEffect, useRef, useTransition, type RefObject } from 'react'
import { noticeActionError } from '@/lib/action-error-notice'
import { toast } from '@/lib/ui'
import { useLeaving } from '@/lib/use-leaving'

interface Refused {
  readonly error: string
}

interface MustConfirm {
  readonly confirm: string
}

export interface SecurityChange {
  readonly busy: boolean
  /**
   * Runs one change; a refusal goes to `onRefused`, a toast unless given. One
   * that only ever leaves for another page has no `onDone`.
   */
  readonly change: <T extends object>(
    run: () => Promise<T | Refused | MustConfirm>,
    onDone?: (result: T) => void,
    onRefused?: (error: string) => void,
  ) => void
  /**
   * The button that is always there. Focus goes to it when a change ends with
   * the focused thing gone: a removed row, or a button switched off meanwhile.
   */
  readonly anchor: RefObject<HTMLButtonElement | null>
  readonly focusAnchor: () => void
}

const FAILED = 'Something went wrong. Try again.'

const showToast = (error: string): void => void toast.error(error)

/**
 * One change to how the account is signed in to. When the server wants a
 * recent proof of who this is, the person goes to give it and comes back here.
 */
export function useSecurityChange(): SecurityChange {
  const [changing, startTransition] = useTransition()
  const { leaving, leaveFor } = useLeaving()

  const change: SecurityChange['change'] = (run, onDone, onRefused = showToast) => {
    startTransition(async () => {
      try {
        const result = await run()
        if ('confirm' in result) leaveFor(result.confirm)
        else if ('error' in result) onRefused(result.error)
        else onDone?.(result)
      } catch (error) {
        // A redirect to Google arrives as a rejection that Next must handle.
        unstable_rethrow(error)
        if (!noticeActionError(error)) onRefused(FAILED)
      }
    })
  }

  const busy = changing || leaving
  const anchor = useRef<HTMLButtonElement>(null)
  const focusAnchor = useCallback((): void => anchor.current?.focus(), [])
  const wasBusy = useRef(false)
  useEffect(() => {
    if (wasBusy.current && !busy && document.activeElement === document.body) focusAnchor()
    wasBusy.current = busy
  }, [busy, focusAnchor])

  return { busy, change, anchor, focusAnchor }
}
