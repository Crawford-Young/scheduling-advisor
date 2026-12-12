import * as React from 'react'
import { needsSharingSetup } from '@/lib/sharing-setup'
import { getCalendarPrefsForUser } from '@/server/queries/calendar-prefs'
import { getPendingFirstRunForUser } from '@/server/queries/first-run'
import { SharingSetupDialog } from './sharing-setup-dialog'

/**
 * Server component for the `(app)` layout: mounts the one-time sharing setup
 * step (cybond-specs#8) only while the session user's `sharingSetupAt` is null
 * (no prefs row counts as unanswered). Server truth, so an answered step never
 * shows again on any device; the action's revalidation drops it here. It waits
 * while a first run is pending (cybond-specs#16), so the two never stack; the
 * first run is read only for a user who still owes the answer. Identity comes
 * from the layout's single `auth()` as a prop, so the gate makes no request
 * reads after an await: those throw once the page's `after()` has closed the
 * shared request store (#682). The prop never reaches the client.
 */
interface SharingSetupGateProps {
  readonly userId: string
}

export async function SharingSetupGate({
  userId,
}: SharingSetupGateProps): Promise<React.JSX.Element | null> {
  const prefs = await getCalendarPrefsForUser(userId)
  if (!needsSharingSetup(prefs)) return null
  if ((await getPendingFirstRunForUser(userId)) !== null) return null
  return <SharingSetupDialog />
}
