'use client'
import * as React from 'react'
import { useState } from 'react'
import { InstallAppRow } from '@/components/install/install-app-row'
import { RemindersRow } from '@/components/reminders/reminders-row'
import {
  connectGoogleCalendar,
  disconnectGoogleCalendar,
  type UnfinishedDisconnect,
} from '@/server/actions/google-calendar'
import {
  connectOutlookCalendar,
  disconnectOutlookCalendar,
} from '@/server/actions/outlook-calendar'
import {
  CalendarConnectionRow,
  type CalendarConnectionState,
  type CalendarConnector,
} from './calendar-connection-row'
import { SettingsSection } from './settings-section'

const UNFINISHED_GOOGLE: Readonly<Record<UnfinishedDisconnect, string>> = {
  import: 'Google Calendar is disconnected, but its import could not be stopped. Try again.',
  disconnect:
    'Nothing more is imported from Google Calendar, but the disconnect was not finished. Try again.',
}
const LEFT_AT_GOOGLE =
  "Cybond no longer has your calendar. To remove it at Google too, open your Google Account's third-party access."

const GOOGLE: CalendarConnector = {
  label: 'Google Calendar',
  connected: 'Connected. Cy uses your Google Calendar to add events you accept.',
  notConnected: 'Not connected. Cy uses your Google Calendar to add events you accept.',
  // True for a grant Google refused and for a disconnect that did not finish.
  stopped:
    'Cybond no longer has access to Google Calendar. Reconnect it so Cy can add the events you accept.',
  stoppedImport:
    'Cybond no longer has access to Google Calendar. Reconnect it to keep importing, or disconnect.',
  importWithoutConnection:
    'Google Calendar is no longer connected. Reconnect to keep importing, or stop the import.',
  connectError: 'Could not connect Google Calendar. Try again.',
  disconnectError: 'Could not disconnect Google Calendar. Try again.',
  disconnect: {
    trigger: 'Disconnect',
    title: 'Disconnect Google Calendar?',
    description: 'Cy stops adding events to Google, and nothing more is imported from it.',
    action: 'Disconnect',
  },
  stopImport: {
    trigger: 'Stop the import',
    title: 'Stop the Google Calendar import?',
    description: 'Nothing more is imported from Google Calendar.',
    action: 'Stop the import',
  },
  onConnect: () => connectGoogleCalendar('/settings#integrations'),
  onDisconnect: async (imported) => {
    const { leftAtGoogle, unfinished } = await (imported
      ? disconnectGoogleCalendar({ imported })
      : disconnectGoogleCalendar())
    return {
      leftAtProvider: leftAtGoogle,
      unfinished: unfinished && UNFINISHED_GOOGLE[unfinished],
    }
  },
}

const LINK_CLASS = 'text-foreground font-medium underline underline-offset-4'

/** Import only: Cy adds nothing to Outlook. Connecting comes back to the calendar picker. */
const OUTLOOK: CalendarConnector = {
  label: 'Outlook Calendar',
  connected: 'Connected. Cybond imports the calendars you pick and changes nothing in Outlook.',
  notConnected: 'Not connected. Import events from the Outlook calendars you pick.',
  stopped:
    'Cybond no longer has access to Outlook Calendar. Reconnect it to import, or disconnect.',
  stoppedImport:
    'Cybond no longer has access to Outlook Calendar. Reconnect it to keep importing, or disconnect.',
  importWithoutConnection:
    'Outlook Calendar is no longer connected. Reconnect to keep importing, or stop the import.',
  connectError: 'Could not connect Outlook Calendar. Try again.',
  disconnectError: 'Could not disconnect Outlook Calendar. Try again.',
  disconnect: {
    trigger: 'Disconnect',
    title: 'Disconnect Outlook Calendar?',
    description: 'Nothing more is imported from Outlook.',
    action: 'Disconnect',
  },
  stopImport: {
    trigger: 'Stop the import',
    title: 'Stop the Outlook Calendar import?',
    description: 'Nothing more is imported from Outlook Calendar.',
    action: 'Stop the import',
  },
  onConnect: () => connectOutlookCalendar('/settings#outlook-import'),
  // Microsoft has no call that ends one app's grant: the person does it there.
  onDisconnect: async (imported) => {
    await (imported ? disconnectOutlookCalendar({ imported }) : disconnectOutlookCalendar())
    return { leftAtProvider: true, unfinished: null }
  },
  stackButtons: true,
  afterDisconnect: (
    <>
      Cybond no longer has access to Outlook. Microsoft may still list it among your apps: remove it
      on the page for your{' '}
      <a
        href="https://account.microsoft.com/privacy/app-access"
        target="_blank"
        rel="noreferrer"
        className={LINK_CLASS}
      >
        personal account
      </a>{' '}
      or your{' '}
      <a
        href="https://myapps.microsoft.com"
        target="_blank"
        rel="noreferrer"
        className={LINK_CLASS}
      >
        work or school account
      </a>
      .
    </>
  ),
}

interface IntegrationsSectionProps extends CalendarConnectionState {
  /** Outlook Calendar's state, or null while Outlook is not offered. */
  readonly outlook?: CalendarConnectionState | null
  /** Why the connect that led back here did not work, in words. */
  readonly notice?: string | null
  readonly remindersEnabled: boolean
  readonly vapidPublicKey: string
}

/** Integrations: the Google Calendar state in its own props, Outlook's beside it. */
export function IntegrationsSection({
  outlook = null,
  notice = null,
  remindersEnabled,
  vapidPublicKey,
  ...google
}: IntegrationsSectionProps): React.JSX.Element {
  const [leftAtGoogle, setLeftAtGoogle] = useState(false)
  const hasNotice = notice !== null
  return (
    <SettingsSection id="integrations" title="Integrations">
      {hasNotice ? (
        <p role="alert" className="text-foreground text-sm">
          {notice}
        </p>
      ) : null}
      {leftAtGoogle ? (
        <p role="status" className="text-foreground text-sm">
          {LEFT_AT_GOOGLE}
        </p>
      ) : null}
      {/* A list, so later integrations add a Row after these. */}
      <div className="divide-border divide-y">
        <CalendarConnectionRow
          connector={GOOGLE}
          hasNotice={hasNotice}
          onLeft={() => setLeftAtGoogle(true)}
          {...google}
        />
        {outlook === null ? null : (
          <CalendarConnectionRow connector={OUTLOOK} hasNotice={hasNotice} {...outlook} />
        )}
        <InstallAppRow />
        <RemindersRow initialEnabled={remindersEnabled} vapidPublicKey={vapidPublicKey} />
      </div>
    </SettingsSection>
  )
}
