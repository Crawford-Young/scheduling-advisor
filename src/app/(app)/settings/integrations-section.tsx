'use client'
import * as React from 'react'
import { useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Card, CardHeader, CardContent, Button } from '@/lib/ui'
import { CARD_TITLE_CLASS } from '@/lib/card-heading'
import { connectGoogleCalendar, disconnectGoogleCalendar } from '@/server/actions/google-calendar'
import type { CalendarConnectionStatus } from '@/server/queries/google-calendar-connection'

interface IntegrationsSectionProps {
  readonly status: CalendarConnectionStatus
}

export function IntegrationsSection({ status }: IntegrationsSectionProps): React.JSX.Element {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const connected = status === 'connected'

  function handleConnect(): void {
    startTransition(async () => {
      await connectGoogleCalendar('/settings')
    })
  }

  function handleDisconnect(): void {
    startTransition(async () => {
      await disconnectGoogleCalendar()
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
      </CardContent>
    </Card>
  )
}
