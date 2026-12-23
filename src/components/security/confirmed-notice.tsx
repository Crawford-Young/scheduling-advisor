'use client'
import { useEffect } from 'react'
import { CONFIRMED_PARAM, withoutConfirmed } from '@/lib/login-callback'
import { toast } from '@/lib/ui'

const NOTICE_MS = 10_000

/**
 * Says, to someone back from confirming who they are, that the change they
 * started is still to be made. The mark leaves the address, so a reload or a
 * shared link does not say it again.
 */
export function ConfirmedNotice(): null {
  useEffect(() => {
    const { pathname, search, hash } = window.location
    if (!new URLSearchParams(search).has(CONFIRMED_PARAM)) return
    // After this page's effects, so the toaster is listening.
    const timer = window.setTimeout(() => {
      window.history.replaceState(null, '', `${withoutConfirmed(`${pathname}${search}`)}${hash}`)
      toast.success("You're confirmed. Nothing has changed yet, so press the button again.", {
        duration: NOTICE_MS,
      })
    }, 0)
    return () => window.clearTimeout(timer)
  }, [])
  return null
}
