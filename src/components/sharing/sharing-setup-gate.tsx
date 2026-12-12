import * as React from 'react'
import { needsSharingSetup } from '@/lib/sharing-setup'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import { getPendingFirstRun } from '@/server/queries/first-run'
import { SharingSetupDialog } from './sharing-setup-dialog'

/**
 * Server component for the `(app)` layout: mounts the one-time sharing setup
 * step (cybond-specs#8) only while the session user's `sharingSetupAt` is null
 * (no prefs row counts as unanswered). Server truth, so an answered step never
 * shows again on any device; the action's revalidation drops it here. It waits
 * while a first run is pending (cybond-specs#16), so the two never stack.
 * Both reads start before the first await: each calls `auth()` (request
 * headers), which throws once the page's `after()` has closed the shared
 * request store (#682).
 */
export async function SharingSetupGate(): Promise<React.JSX.Element | null> {
  const [prefs, pendingFirstRun] = await Promise.all([getCalendarPrefs(), getPendingFirstRun()])
  if (!needsSharingSetup(prefs)) return null
  if (pendingFirstRun !== null) return null
  return <SharingSetupDialog />
}
