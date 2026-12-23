'use client'
import { useTransition } from 'react'
import { noticeActionError } from '@/lib/action-error-notice'
import { toast } from '@/lib/ui'

interface Refused {
  readonly error: string
}

interface MustConfirm {
  readonly confirm: string
}

export interface SecurityChange {
  readonly busy: boolean
  /** Runs one change; a refusal goes to `onRefused`, a toast unless given. */
  readonly change: <T extends object>(
    run: () => Promise<T | Refused | MustConfirm>,
    onDone: (result: T) => void,
    onRefused?: (error: string) => void,
  ) => void
}

const FAILED = 'Something went wrong. Try again.'

const showToast = (error: string): void => void toast.error(error)

/**
 * One change to how the account is signed in to. When the server wants a
 * recent proof of who this is, the person goes to give it and comes back here.
 */
export function useSecurityChange(): SecurityChange {
  const [busy, startTransition] = useTransition()

  const change: SecurityChange['change'] = (run, onDone, onRefused = showToast) => {
    startTransition(async () => {
      try {
        const result = await run()
        if ('confirm' in result) window.location.assign(result.confirm)
        else if ('error' in result) onRefused(result.error)
        else onDone(result)
      } catch (error) {
        if (!noticeActionError(error)) onRefused(FAILED)
      }
    })
  }

  return { busy, change }
}
