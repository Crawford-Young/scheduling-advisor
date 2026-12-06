'use client'
import * as React from 'react'
import { useTransition } from 'react'
import { unstable_rethrow, useRouter } from 'next/navigation'
import { Card, CardHeader, CardContent, Button, toast } from '@/lib/ui'
import { CARD_TITLE_CLASS } from '@/lib/card-heading'
import { InstallAppRow } from '@/components/install/install-app-row'
import { RemindersRow } from '@/components/reminders/reminders-row'
import { connectGoogleCalendar, disconnectGoogleCalendar } from '@/server/actions/google-calendar'
import type { CalendarConnectionStatus } from '@/server/queries/google-calendar-connection'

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
    <Card>
      <CardHeader>
        <h2 className={CARD_TITLE_CLASS}>Integrations</h2>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <p className="font-medium">Google Calendar</p>
            <p className="text-muted-foreground text-sm">
              Cy uses your Google Calendar to add events you accept.
            </p>
            <p className="text-muted-foreground text-sm">
              {connected ? 'Connected' : 'Not connected'}
            </p>
          </div>
          {connected ? (
            <Button variant="outline" onClick={handleDisconnect} disabled={isPending}>
              Disconnect
            </Button>
          ) : (
            <Button onClick={handleConnect} disabled={isPending}>
              Connect
            </Button>
          )}
        </div>
        <InstallAppRow />
        <RemindersRow initialEnabled={remindersEnabled} vapidPublicKey={vapidPublicKey} />
      </CardContent>
    </Card>
  )
}
