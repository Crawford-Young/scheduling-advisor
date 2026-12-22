'use client'

import * as React from 'react'
import { captureTimeZone } from '@/server/actions/time-zone'
import { zoneToCapture } from '@/lib/stored-time-zone'
import { noticeThen } from '@/lib/action-error-notice'

/** Session flag: the capture was tried in this tab's session. */
export const CAPTURE_TRIED_KEY = 'cybond.time-zone-capture'

function triedThisSession(): boolean {
  try {
    return window.sessionStorage.getItem(CAPTURE_TRIED_KEY) !== null
  } catch {
    return false
  }
}

function markTried(): void {
  try {
    window.sessionStorage.setItem(CAPTURE_TRIED_KEY, '1')
  } catch {
    // Storage blocked: the stored zone still stops the call once it is written.
  }
}

interface TimeZoneCaptureProps {
  /** The session user's `users.timezone`. */
  readonly storedTimeZone: string
}

/**
 * Stores the browser's zone in `users.timezone` while it still holds the
 * default UTC (#362), so the MCP answers in the person's zone. At most one
 * call per session; the action's own guarded UPDATE never overwrites a zone
 * the person chose. Renders nothing.
 */
export function TimeZoneCapture({ storedTimeZone }: TimeZoneCaptureProps): null {
  React.useEffect(() => {
    const zone = zoneToCapture(storedTimeZone, Intl.DateTimeFormat().resolvedOptions().timeZone)
    if (zone === null || triedThisSession()) return
    markTried()
    // A best effort: a failure is retried in the next session.
    captureTimeZone({ timeZone: zone }).catch(noticeThen(undefined))
  }, [storedTimeZone])

  return null
}
