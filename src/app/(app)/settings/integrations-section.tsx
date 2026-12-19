'use client'
import * as React from 'react'
import { useId, useState, useTransition } from 'react'
import { unstable_rethrow, useRouter } from 'next/navigation'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  Label,
  RadioGroup,
  RadioGroupItem,
  toast,
} from '@/lib/ui'
import { Row } from '@/components/ui-shims/row'
import { InstallAppRow } from '@/components/install/install-app-row'
import { RemindersRow } from '@/components/reminders/reminders-row'
import { connectGoogleCalendar, disconnectGoogleCalendar } from '@/server/actions/google-calendar'
import type { CalendarConnectionStatus } from '@/server/queries/google-calendar-connection'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import type { ImportDisconnectMode } from '@/lib/google-import'
import { SettingsSection } from './settings-section'

// Generic on purpose: an action's own error text never reaches the page.
const CONNECT_ERROR = 'Could not connect Google Calendar. Try again.'
const DISCONNECT_ERROR = 'Could not disconnect Google Calendar. Try again.'

interface IntegrationsSectionProps {
  readonly status: CalendarConnectionStatus
  readonly remindersEnabled: boolean
  readonly vapidPublicKey: string
  /** The person has Google calendars in the import picker: Disconnect asks about their events. */
  readonly hasImportedCalendars?: boolean
  /**
   * Not connected, yet a calendar is still selected: a disconnect cleared the
   * tokens but its import step failed (#407). Offers to finish it.
   */
  readonly unfinishedDisconnect?: boolean
}

export function IntegrationsSection({
  status,
  remindersEnabled,
  vapidPublicKey,
  hasImportedCalendars = false,
  unfinishedDisconnect = false,
}: IntegrationsSectionProps): React.JSX.Element {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const connected = status === 'connected'
  const unfinished = !connected && unfinishedDisconnect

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

  function handleDisconnect(imported?: ImportDisconnectMode): void {
    startTransition(async () => {
      try {
        await (imported ? disconnectGoogleCalendar({ imported }) : disconnectGoogleCalendar())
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
          description={
            unfinished
              ? "Not connected, but the last disconnect didn't finish: finish it to stop the import."
              : `${connected ? 'Connected' : 'Not connected'}. Cy uses your Google Calendar to add events you accept.`
          }
          trailing={
            connected ? (
              hasImportedCalendars ? (
                <DisconnectWithImport onDisconnect={handleDisconnect} disabled={isPending} />
              ) : (
                <Button variant="outline" onClick={() => handleDisconnect()} disabled={isPending}>
                  Disconnect
                </Button>
              )
            ) : unfinished ? (
              <div className="flex flex-wrap justify-end gap-2">
                <DisconnectWithImport
                  onDisconnect={handleDisconnect}
                  disabled={isPending}
                  triggerLabel="Finish disconnecting"
                />
                <Button onClick={handleConnect} disabled={isPending}>
                  Connect
                </Button>
              </div>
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

interface DisconnectWithImportProps {
  readonly onDisconnect: (imported: ImportDisconnectMode) => void
  readonly disabled: boolean
  /** The button that opens the dialog: Disconnect, or Finish disconnecting (#407). */
  readonly triggerLabel?: string
}

/** Disconnect for a person importing from Google: keep (the default) or remove its events. */
function DisconnectWithImport({
  onDisconnect,
  disabled,
  triggerLabel = 'Disconnect',
}: DisconnectWithImportProps): React.JSX.Element {
  const id = useId()
  const [imported, setImported] = useState<ImportDisconnectMode>('keep')
  return (
    <AlertDialog onOpenChange={(open) => (open ? setImported('keep') : undefined)}>
      <AlertDialogTrigger asChild>
        <Button variant="outline" disabled={disabled}>
          {triggerLabel}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent className={DIALOG_GUTTER_CLASS}>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect Google Calendar?</AlertDialogTitle>
          <AlertDialogDescription>
            Cy stops adding events to Google, and nothing more is imported from it.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="space-y-2">
          <p id={`${id}-label`} className="text-foreground text-sm font-medium">
            Imported events
          </p>
          <RadioGroup
            aria-labelledby={`${id}-label`}
            value={imported}
            onValueChange={(value) => setImported(value === 'remove' ? 'remove' : 'keep')}
          >
            <div className="flex items-center gap-2">
              <RadioGroupItem id={`${id}-keep`} value="keep" />
              <Label htmlFor={`${id}-keep`} className="flex min-h-10 items-center">
                Keep them in Cybond
              </Label>
            </div>
            <div className="flex items-start gap-2">
              <RadioGroupItem
                id={`${id}-remove`}
                value="remove"
                aria-describedby={`${id}-remove-note`}
                className="mt-3"
              />
              <div>
                <Label htmlFor={`${id}-remove`} className="flex min-h-10 items-center">
                  Remove upcoming ones
                </Label>
                <p id={`${id}-remove-note`} className="text-muted-foreground text-xs">
                  Events you marked fixed, or that already happened, stay.
                </p>
              </div>
            </div>
          </RadioGroup>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => onDisconnect(imported)}>Disconnect</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
