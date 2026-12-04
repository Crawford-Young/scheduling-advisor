import * as React from 'react'
import { needsSharingSetup } from '@/lib/sharing-setup'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import { SharingSetupDialog } from './sharing-setup-dialog'

/**
 * Server component for the `(app)` layout: mounts the one-time sharing setup
 * step (cybond-specs#8) only while the session user's `sharingSetupAt` is null
 * (no prefs row counts as unanswered). Server truth, so an answered step never
 * shows again on any device; the action's revalidation drops it here.
 */
export async function SharingSetupGate(): Promise<React.JSX.Element | null> {
  const prefs = await getCalendarPrefs()
  return needsSharingSetup(prefs) ? <SharingSetupDialog /> : null
}
