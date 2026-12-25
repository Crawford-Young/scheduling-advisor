import { ViewTransition } from 'react'
import { auth } from '@/auth'
import { redirectToLoginAt } from '@/server/login-redirect'
import { db } from '@/db'
import { users } from '@/db/schema'
import { eq } from 'drizzle-orm'
import { LayoutTemplate } from 'lucide-react'
import { SettingsForm } from './settings-form'
import type { CalendarConnectionState } from './calendar-connection-row'
import { IntegrationsSection } from './integrations-section'
import { GoogleImportSection } from './google-import-section'
import { ConnectedAppsSection } from './connected-apps-section'
import { DeleteAccountSection } from './delete-account-section'
import { SettingsSection } from './settings-section'
import { ScrollToHash } from '@/components/common/scroll-to-hash'
import { BackLink } from '@/components/layout/back-link'
import { ListRowLink } from '@/components/ui-shims/list-row'
import { backTargetFor } from '@/lib/back-link'
import { env } from '@/env'
import type { CalendarProvider } from '@/lib/calendar-provider'
import { connectNotice } from '@/lib/connections'
import type { ImportCalendarView } from '@/lib/google-import'
import { DEFAULT_UNIT_PREFS } from '@/lib/units'
import { getCalendarPrefs } from '@/server/queries/calendar-prefs'
import {
  getCalendarConnection,
  hasGoogleImportScopes,
  type CalendarConnectionStatus,
} from '@/server/queries/google-calendar-connection'
import { getOutlookConnection } from '@/server/queries/outlook-connection'
import { hasSelectedImportCalendars, listImportCalendars } from '@/server/google-import/manage'
import { listConnections } from '@/server/oauth/store'
import { getTokenBalance } from '@/server/queries/tokens'
import { getViewerTimeZone } from '@/server/viewer-zone'
import { settingsTimeZone, timeZoneOptions } from '@/lib/user-time-zone'
import {
  DEFAULT_WAKE_MINUTES,
  DEFAULT_SLEEP_MINUTES,
  MAX_DISPLAY_MINUTES,
} from '@/lib/calendar-windows'

/**
 * Seconds this page's server actions may run (Next takes their `maxDuration`
 * from the page), pinned rather than left to the platform's default (#407
 * review). The function dies this long after its request starts, so "Sync now"
 * and a pick's first sync (in that action's `after()`) end every lease at the
 * request's start plus `SETTINGS_MAX_DURATION_S`, less a margin: this must equal
 * it, and the page's test holds the two together. A literal: Next reads it
 * statically.
 */
export const maxDuration = 60

interface SettingsPageProps {
  readonly searchParams: Promise<{
    from?: string | string[]
    connect?: string | string[]
    left?: string | string[]
  }>
}

interface ImportState extends CalendarConnectionState {
  readonly calendars: readonly ImportCalendarView[]
}

/**
 * One provider's row and picker. The calendars (cybond-specs#44) are read only
 * while it is connected. #407: not connected, yet a calendar is still selected
 * for import: Integrations offers to reconnect, or to disconnect or stop the import.
 */
async function importState(
  userId: string,
  provider: CalendarProvider,
  status: CalendarConnectionStatus,
): Promise<ImportState> {
  if (status !== 'connected') {
    const importWithoutConnection = await hasSelectedImportCalendars(userId, provider)
    return { status, calendars: [], importWithoutConnection }
  }
  const calendars = await listImportCalendars(userId, provider)
  return { status, calendars, hasImportedCalendars: calendars.length > 0 }
}

/** Also of someone whose connection ended with a calendar still picked for import. */
const isLinked = ({ status, importWithoutConnection }: ImportState): boolean =>
  status === 'connected' || (importWithoutConnection ?? false)

export default async function SettingsPage({
  searchParams,
}: SettingsPageProps): Promise<React.JSX.Element> {
  const session = await auth()
  if (!session?.user?.id) redirectToLoginAt('/settings')
  // #804: a back link only when a link said where it came from.
  const params = await searchParams
  const back = backTargetFor(params.from)
  const user = await db.query.users.findFirst({ where: eq(users.id, session.user.id) })
  const prefs = await getCalendarPrefs()
  const [calendarStatus, outlookStatus] = await Promise.all([
    getCalendarConnection(session.user.id),
    getOutlookConnection(session.user.id),
  ])
  const googleConnected = calendarStatus === 'connected'
  const [importAllowed, google, outlook] = await Promise.all([
    googleConnected ? hasGoogleImportScopes(session.user.id) : false,
    importState(session.user.id, 'google', calendarStatus),
    // Null while Outlook is not offered: the page then names it nowhere.
    outlookStatus === null ? null : importState(session.user.id, 'outlook', outlookStatus),
  ])
  const [connections, timeZone, credits] = await Promise.all([
    listConnections(session.user.id),
    getViewerTimeZone(),
    getTokenBalance(session.user.id),
  ])
  const plan = user?.plan ?? null
  const hasStripeCustomer = Boolean(user?.stripeCustomerId)
  // The stored zone the MCP reads (#362), not the browser's `tz` cookie.
  const storedTimeZone = settingsTimeZone(user?.timezone)

  return (
    <ViewTransition enter="reveal-enter" default="none">
      <div className="mx-auto max-w-2xl">
        <ScrollToHash />
        {back && (
          <div className="mb-2">
            <BackLink href={back.href} label={back.label} />
          </div>
        )}
        <h1 className="text-foreground mb-6 text-2xl font-bold tracking-tight">Settings</h1>
        <SettingsForm
          initialName={user?.name ?? ''}
          initialBio={user?.bio ?? ''}
          initialUsername={user?.username ?? ''}
          initialBirthYear={user?.birthYear ?? null}
          initialMassUnit={user?.massUnit ?? DEFAULT_UNIT_PREFS.massUnit}
          initialDistanceUnit={user?.distanceUnit ?? DEFAULT_UNIT_PREFS.distanceUnit}
          initialWakeMinutes={prefs?.workingHoursStart ?? DEFAULT_WAKE_MINUTES}
          // TimeInput has no 24:00 representation; migrated hour-24 (1440) rows clamp to 23:59.
          initialSleepMinutes={Math.min(
            prefs?.workingHoursEnd ?? DEFAULT_SLEEP_MINUTES,
            MAX_DISPLAY_MINUTES,
          )}
          initialUse24h={prefs?.use24h ?? false}
          initialDayOverrides={prefs?.dayOverrides ?? {}}
          initialTtlDays={prefs?.ttlDays ?? null}
          initialDefaultVisibility={prefs?.defaultVisibility ?? 'private'}
          initialShareDetailsByDefault={prefs?.shareDetailsByDefault ?? false}
          initialTimeZone={storedTimeZone}
          timeZoneOptions={timeZoneOptions(storedTimeZone)}
        >
          {/* #828: templates live on their own page; the anchor stays for old links. */}
          <SettingsSection
            id="templates"
            title="My templates"
            description="Private. Make and edit them on the Templates page."
          >
            <ul>
              <ListRowLink
                href="/templates"
                icon={<LayoutTemplate className="h-4 w-4" />}
                label="Templates"
              />
            </ul>
          </SettingsSection>
          <IntegrationsSection
            status={google.status}
            notice={connectNotice(params.connect, params.left, {
              outlookOffered: outlook !== null,
            })}
            remindersEnabled={prefs?.remindersEnabled ?? false}
            vapidPublicKey={env.NEXT_PUBLIC_VAPID_PUBLIC_KEY}
            hasImportedCalendars={google.hasImportedCalendars}
            importWithoutConnection={google.importWithoutConnection}
            outlook={outlook}
          />
          {/* Each control saves on its own: nothing here joins the sticky Save. */}
          {googleConnected ? (
            <GoogleImportSection
              importAllowed={importAllowed}
              calendars={google.calendars}
              timeZone={timeZone}
              use24h={prefs?.use24h ?? false}
            />
          ) : null}
          {outlook?.status === 'connected' ? (
            <GoogleImportSection
              provider="outlook"
              importAllowed
              calendars={outlook.calendars}
              timeZone={timeZone}
              use24h={prefs?.use24h ?? false}
            />
          ) : null}
          {/* Disconnect is its own action: nothing here joins the sticky Save. */}
          <ConnectedAppsSection
            connections={connections}
            timeZone={timeZone}
            use24h={prefs?.use24h ?? false}
          />
          <DeleteAccountSection
            username={user?.username ?? null}
            // A comped plan was given, so there is no subscription behind it.
            subscription={
              plan !== null && plan !== 'comped'
                ? 'active'
                : hasStripeCustomer
                  ? 'possible'
                  : 'none'
            }
            credits={credits}
            // Deleting asks Google and Microsoft nothing, so imported events, and the
            // ones Cybond added to Google, are still there.
            googleCalendarLinked={isLinked(google)}
            outlookCalendarLinked={outlook !== null && isLinked(outlook)}
          />
        </SettingsForm>
      </div>
    </ViewTransition>
  )
}
