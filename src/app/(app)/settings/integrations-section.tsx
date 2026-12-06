'use client'
import * as React from 'react'
import { useTransition } from 'react'
import { unstable_rethrow, useRouter } from 'next/navigation'
import { Button, toast } from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import { InstallAppRow } from '@/components/install/install-app-row'
import { RemindersRow } from '@/components/reminders/reminders-row'
import { connectGoogleCalendar, disconnectGoogleCalendar } from '@/server/actions/google-calendar'
import type { CalendarConnectionStatus } from '@/server/queries/google-calendar-connection'
import { SettingsSection } from './settings-section'

// Generic on purpose: an action's own error text never reaches the page.
const CONNECT_ERROR = 'Could not connect Google Calendar. Try again.'
const DISCONNECT_ERROR = 'Could not disconnect Google Calendar. Try again.'

interface IntegrationsSectionProps {
  readonly status: CalendarConnectionStatus
  readonly remindersEnabled: boolean
  readonly vapidPublicKey: string
}

export function IntegrationsSection({
  status,
  remindersEnabled,
  vapidPublicKey,
}: IntegrationsSectionProps): React.JSX.Element {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const connected = status === 'connected'

  function handleConnect(): void {
    startTransition(async () => {
      try {
        await connectGoogleCalendar('/settings')
      } catch (err) {
        // Success is a redirect to Google, which arrives as a rejection that
        // Next must handle; only a real failure reaches the toast.
        unstable_rethrow(err)
        toast.error(CONNECT_ERROR)
      }
    })
  }

  function handleDisconnect(): void {
    startTransition(async () => {
      try {
        await disconnectGoogleCalendar()
      } catch {
        toast.error(DISCONNECT_ERROR)
      }
      // Refresh either way: a failure can land after the tokens were cleared.
      router.refresh()
    })
  }

  return (
    <SettingsSection id="integrations" title="Integrations">
      {/* A list, so later integrations add a Row after this one. */}
      <div className="divide-border divide-y">
        <Row
          label="Google Calendar"
          description={`${connected ? 'Connected' : 'Not connected'}. Cy uses your Google Calendar to add events you accept.`}
          trailing={
            connected ? (
              <Button variant="outline" onClick={handleDisconnect} disabled={isPending}>
                Disconnect
              </Button>
            ) : (
              <Button onClick={handleConnect} disabled={isPending}>
                Connect
              </Button>
            )
          }
        />
        <InstallAppRow />
        <RemindersRow initialEnabled={remindersEnabled} vapidPublicKey={vapidPublicKey} />
      </div>
    </SettingsSection>
  )
}
