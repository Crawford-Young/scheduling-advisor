import { useCallback, useEffect, useRef } from 'react'
import { noticeActionError } from '@/lib/action-error-notice'
import { HTTP_UNAUTHORIZED, SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'

/** Signed in, read only and never cached: it answers when a page could load too. */
const CHECK_ENDPOINT = '/api/reminders/due'
const CHECK_TIMEOUT_MS = 10_000
export const FIRST_RETRY_MS = 2_000
export const LONGEST_RETRY_MS = 30_000
const RETRY_GROWTH = 2

type Reach = 'reachable' | 'unreachable' | 'signed-out'

async function checkServer(): Promise<Reach> {
  try {
    const response = await fetch(CHECK_ENDPOINT, {
      cache: 'no-store',
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    })
    if (response.status === HTTP_UNAUTHORIZED) return 'signed-out'
    return response.ok ? 'reachable' : 'unreachable'
  } catch {
    return 'unreachable'
  }
}

/**
 * Runs `refresh` once the server answers again. Call the returned function
 * after a save whose answer never came: `router.refresh()` with no connection
 * leaves the page for the browser's own error page, so the page's data is read
 * again only after a small request got through. Checks at once, then after
 * growing waits and whenever the browser says it is back online. A second call
 * replaces the first; leaving the page ends it, and a call after that does
 * nothing; an ended session ends it with the signed-out notice.
 */
export function useRefreshWhenReachable(refresh: () => void): () => void {
  const refreshRef = useRef(refresh)
  useEffect(() => {
    refreshRef.current = refresh
  })
  const stopRef = useRef<(() => void) | undefined>(undefined)
  const mountedRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      stopRef.current?.()
    }
  }, [])

  return useCallback((): void => {
    if (!mountedRef.current) return
    stopRef.current?.()
    let timer: ReturnType<typeof setTimeout> | undefined
    let wait = FIRST_RETRY_MS
    // Only the newest check may act: `online` can start one while another is in the air.
    let latest = 0

    function stop(): void {
      latest += 1
      clearTimeout(timer)
      window.removeEventListener('online', check)
    }

    async function check(): Promise<void> {
      clearTimeout(timer)
      const mine = ++latest
      const reach = await checkServer()
      if (mine !== latest) return
      if (reach === 'unreachable') {
        timer = setTimeout(check, wait)
        wait = Math.min(wait * RETRY_GROWTH, LONGEST_RETRY_MS)
        return
      }
      stop()
      if (reach === 'signed-out') noticeActionError(new Error(SIGNED_OUT_ACTION_MESSAGE))
      else refreshRef.current()
    }

    stopRef.current = stop
    window.addEventListener('online', check)
    void check()
  }, [])
}
