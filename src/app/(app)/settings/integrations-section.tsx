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
  Label,
  RadioGroup,
  RadioGroupItem,
  toast,
} from '@/lib/ui'
import { HeldButton } from '@/components/common/held-button'
import { Row } from '@/components/ui-shims/row'
import { InstallAppRow } from '@/components/install/install-app-row'
import { RemindersRow } from '@/components/reminders/reminders-row'
import {
  connectGoogleCalendar,
  disconnectGoogleCalendar,
  type UnfinishedDisconnect,
} from '@/server/actions/google-calendar'
import type { CalendarConnectionStatus } from '@/server/queries/google-calendar-connection'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import type { ImportDisconnectMode } from '@/lib/google-import'
import { SettingsSection } from './settings-section'
import { noticeActionError } from '@/lib/action-error-notice'

// Generic on purpose: an action's own error text never reaches the page.
const CONNECT_ERROR = 'Could not connect Google Calendar. Try again.'
const DISCONNECT_ERROR = 'Could not disconnect Google Calendar. Try again.'
const UNFINISHED_ERROR: Readonly<Record<UnfinishedDisconnect, string>> = {
  import: 'Google Calendar is disconnected, but its import could not be stopped. Try again.',
  disconnect:
    'Nothing more is imported from Google Calendar, but the disconnect was not finished. Try again.',
}
const LEFT_AT_GOOGLE =
  "Cybond no longer has your calendar. To remove it at Google too, open your Google Account's third-party access."

interface IntegrationsSectionProps {
  readonly status: CalendarConnectionStatus
  /** Why the connect that led back here did not work, in words. */
  readonly notice?: string | null
  readonly remindersEnabled: boolean
  readonly vapidPublicKey: string
  /** The person has Google calendars in the import picker: Disconnect asks about their events. */
  readonly hasImportedCalendars?: boolean
  /**
   * Not connected, yet a calendar is still selected for import (#407). Offers
   * to reconnect, then to disconnect while the account is on record, or else to
   * stop the import.
   */
  readonly importWithoutConnection?: boolean
}

export function IntegrationsSection({
  status,
  notice = null,
  remindersEnabled,
  vapidPublicKey,
  hasImportedCalendars = false,
  importWithoutConnection = false,
}: IntegrationsSectionProps): React.JSX.Element {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [leftAtGoogle, setLeftAtGoogle] = useState(false)
  const connected = status === 'connected'
  const reconnectNeeded = status === 'reconnect_needed'
  const selectedWithoutConnection = !connected && importWithoutConnection
  const reconnectReason = importWithoutConnection
    ? 'to keep importing, or disconnect.'
    : 'so Cy can add the events you accept.'

  function handleConnect(): void {
    startTransition(async () => {
      try {
        await connectGoogleCalendar('/settings#integrations')
      } catch (err) {
        // Success is a redirect to Google, which arrives as a rejection that
        // Next must handle; only a real failure reaches the toast.
        unstable_rethrow(err)
        if (!noticeActionError(err)) toast.error(CONNECT_ERROR)
      }
    })
  }

  function handleDisconnect(imported?: ImportDisconnectMode): void {
    startTransition(async () => {
      try {
        const { leftAtGoogle: left, unfinished } = await (imported
          ? disconnectGoogleCalendar({ imported })
          : disconnectGoogleCalendar())
        // Kept once said: trying the import again finds no grant, and says nothing of it.
        setLeftAtGoogle((said) => said || left)
        if (unfinished) toast.error(UNFINISHED_ERROR[unfinished])
        // A refused connect's words are in the address, and about the account just let go.
        if (notice !== null) router.replace('/settings#integrations', { scroll: false })
      } catch (error) {
        // The notice alone, no refresh: nothing ran, and from an older build's
        // tab a refresh reloads the page, dropping the notice and any draft.
        if (noticeActionError(error)) return
        toast.error(DISCONNECT_ERROR)
      }
      // Refresh either way: a failure can land after the tokens were cleared.
      router.refresh()
    })
  }

  return (
    <SettingsSection id="integrations" title="Integrations">
      {notice === null ? null : (
        <p role="alert" className="text-foreground text-sm">
          {notice}
        </p>
      )}
      {leftAtGoogle ? (
        <p role="status" className="text-foreground text-sm">
          {LEFT_AT_GOOGLE}
        </p>
      ) : null}
      {/* A list, so later integrations add a Row after this one. */}
      <div className="divide-border divide-y">
        <Row
          label="Google Calendar"
          description={
            reconnectNeeded
              ? // True for a grant Google refused and for a disconnect that did not finish.
                `Cybond no longer has access to Google Calendar. Reconnect it ${reconnectReason}`
              : selectedWithoutConnection
                ? 'Google Calendar is no longer connected. Reconnect to keep importing, or stop the import.'
                : `${connected ? 'Connected' : 'Not connected'}. Cy uses your Google Calendar to add events you accept.`
          }
          trailing={
            connected ? (
              hasImportedCalendars ? (
                <DisconnectWithImport
                  onDisconnect={handleDisconnect}
                  disabled={isPending}
                  copy={DISCONNECT_COPY}
                />
              ) : (
                <HeldButton
                  variant="outline"
                  onClick={() => handleDisconnect()}
                  disabled={isPending}
                >
                  Disconnect
                </HeldButton>
              )
            ) : selectedWithoutConnection || reconnectNeeded ? (
              <div className="flex flex-wrap justify-end gap-2">
                <HeldButton dimmed onClick={handleConnect} disabled={isPending}>
                  Reconnect
                </HeldButton>
                {selectedWithoutConnection ? (
                  <DisconnectWithImport
                    onDisconnect={handleDisconnect}
                    disabled={isPending}
                    copy={reconnectNeeded ? DISCONNECT_COPY : STOP_IMPORT_COPY}
                  />
                ) : (
                  <HeldButton
                    variant="outline"
                    onClick={() => handleDisconnect()}
                    disabled={isPending}
                  >
                    Disconnect
                  </HeldButton>
                )}
              </div>
            ) : (
              <HeldButton dimmed onClick={handleConnect} disabled={isPending}>
                Connect
              </HeldButton>
            )
          }
        />
        <InstallAppRow />
        <RemindersRow initialEnabled={remindersEnabled} vapidPublicKey={vapidPublicKey} />
      </div>
    </SettingsSection>
  )
}

/** The words of a keep-or-remove dialog: its button, title, description and action. */
interface DisconnectCopy {
  readonly trigger: string
  readonly title: string
  readonly description: string
  readonly action: string
}

const DISCONNECT_COPY: DisconnectCopy = {
  trigger: 'Disconnect',
  title: 'Disconnect Google Calendar?',
  description: 'Cy stops adding events to Google, and nothing more is imported from it.',
  action: 'Disconnect',
}

/**
 * Not connected, with no account on record, and calendars still selected (#407):
 * left by an older build, which let go of the account before its import stopped.
 * While an account is on record the words are DISCONNECT_COPY's. The same action
 * stops the import.
 */
const STOP_IMPORT_COPY: DisconnectCopy = {
  trigger: 'Stop the import',
  title: 'Stop the Google Calendar import?',
  description: 'Nothing more is imported from Google Calendar.',
  action: 'Stop the import',
}

interface DisconnectWithImportProps {
  readonly onDisconnect: (imported: ImportDisconnectMode) => void
  readonly disabled: boolean
  readonly copy: DisconnectCopy
}

/** Disconnect, or stop the import, for a person importing from Google: keep (the default) or remove its events. */
function DisconnectWithImport({
  onDisconnect,
  disabled,
  copy,
}: DisconnectWithImportProps): React.JSX.Element {
  const id = useId()
  const [imported, setImported] = useState<ImportDisconnectMode>('keep')
  return (
    <AlertDialog onOpenChange={(open) => (open ? setImported('keep') : undefined)}>
      <AlertDialogTrigger asChild>
        <HeldButton variant="outline" disabled={disabled}>
          {copy.trigger}
        </HeldButton>
      </AlertDialogTrigger>
      <AlertDialogContent className={DIALOG_GUTTER_CLASS}>
        <AlertDialogHeader>
          <AlertDialogTitle>{copy.title}</AlertDialogTitle>
          <AlertDialogDescription>{copy.description}</AlertDialogDescription>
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
                  Events you marked fixed, or that already happened, stay. Series you merged in
                  Cybond stay too.
                </p>
              </div>
            </div>
          </RadioGroup>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={() => onDisconnect(imported)}>
            {copy.action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
