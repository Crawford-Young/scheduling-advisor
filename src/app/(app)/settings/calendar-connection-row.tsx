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
import type { CalendarConnectionStatus } from '@/server/queries/google-calendar-connection'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import type { ImportDisconnectMode } from '@/lib/google-import'
import { noticeActionError } from '@/lib/action-error-notice'

/** The words of a keep-or-remove dialog: its button, title, description and action. */
interface DisconnectCopy {
  readonly trigger: string
  readonly title: string
  readonly description: string
  readonly action: string
}

/** What a disconnect that ran came to. */
export interface DisconnectOutcome {
  /** The provider may still list Cybond among the person's apps. */
  readonly leftAtProvider: boolean
  /** The part that has to be tried again, in words, or null when nothing is left. */
  readonly unfinished: string | null
}

/** One calendar provider's words and actions on the Integrations row. */
export interface CalendarConnector {
  readonly label: string
  readonly connected: string
  readonly notConnected: string
  /** The connection stopped working, with nothing and with something selected for import. */
  readonly stopped: string
  readonly stoppedImport: string
  /** Not connected, yet a calendar is still selected for import. */
  readonly importWithoutConnection: string
  // Generic on purpose: an action's own error text never reaches the page.
  readonly connectError: string
  readonly disconnectError: string
  readonly disconnect: DisconnectCopy
  /**
   * Not connected, with no account on record, and calendars still selected
   * (#407). While an account is on record the words are `disconnect`'s. The
   * same action stops the import.
   */
  readonly stopImport: DisconnectCopy
  readonly onConnect: () => Promise<void>
  readonly onDisconnect: (imported?: ImportDisconnectMode) => Promise<DisconnectOutcome>
  /** On a phone, puts Reconnect and Disconnect under the words. */
  readonly stackButtons?: boolean
  /** What is left to do at the provider once the person has disconnected here. */
  readonly afterDisconnect?: React.ReactNode
}

export interface CalendarConnectionState {
  readonly status: CalendarConnectionStatus
  /** The person has this provider's calendars in the import picker: Disconnect asks about their events. */
  readonly hasImportedCalendars?: boolean
  /**
   * Not connected, yet a calendar is still selected for import (#407). Offers
   * to reconnect, then to disconnect while the account is on record, or else to
   * stop the import.
   */
  readonly importWithoutConnection?: boolean
}

interface CalendarConnectionRowProps extends CalendarConnectionState {
  readonly connector: CalendarConnector
  /** A refused connect's words are on the page: they leave its address on disconnect. */
  readonly hasNotice: boolean
  /** The provider may still list Cybond after a disconnect, for words outside the row. */
  readonly onLeft?: () => void
}

function describe(
  connector: CalendarConnector,
  status: CalendarConnectionStatus,
  importWithoutConnection: boolean,
): string {
  if (status === 'connected') return connector.connected
  if (status === 'reconnect_needed') {
    return importWithoutConnection ? connector.stoppedImport : connector.stopped
  }
  return importWithoutConnection ? connector.importWithoutConnection : connector.notConnected
}

/** One provider's calendar: its state in words, and connecting, reconnecting or letting go of it. */
export function CalendarConnectionRow({
  connector,
  hasNotice,
  onLeft,
  status,
  hasImportedCalendars = false,
  importWithoutConnection = false,
}: CalendarConnectionRowProps): React.JSX.Element {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [letGo, setLetGo] = useState(false)
  const connected = status === 'connected'
  const reconnectNeeded = status === 'reconnect_needed'
  const asksAboutImport = connected ? hasImportedCalendars : importWithoutConnection
  const canLetGo = connected || reconnectNeeded || importWithoutConnection

  function handleConnect(): void {
    startTransition(async () => {
      try {
        await connector.onConnect()
      } catch (err) {
        // Success is a redirect to the provider, which arrives as a rejection
        // that Next must handle; only a real failure reaches the toast.
        unstable_rethrow(err)
        if (!noticeActionError(err)) toast.error(connector.connectError)
      }
    })
  }

  function handleDisconnect(imported?: ImportDisconnectMode): void {
    startTransition(async () => {
      try {
        const { leftAtProvider, unfinished } = await connector.onDisconnect(imported)
        // Kept once said: trying the import again finds no grant, and says nothing of it.
        if (leftAtProvider) {
          setLetGo(true)
          onLeft?.()
        }
        if (unfinished) toast.error(unfinished)
        // A refused connect's words are in the address, and about the account just let go.
        if (hasNotice) router.replace('/settings#integrations', { scroll: false })
      } catch (error) {
        // The notice alone, no refresh: nothing ran, and from an older build's
        // tab a refresh reloads the page, dropping the notice and any draft.
        if (noticeActionError(error)) return
        toast.error(connector.disconnectError)
      }
      // Refresh either way: a failure can land after the tokens were cleared.
      router.refresh()
    })
  }

  const connect = connected ? null : (
    <Button onClick={handleConnect} disabled={isPending}>
      {canLetGo ? 'Reconnect' : 'Connect'}
    </Button>
  )
  const letGoControl = !canLetGo ? null : asksAboutImport ? (
    <DisconnectWithImport
      onDisconnect={handleDisconnect}
      disabled={isPending}
      copy={connected || reconnectNeeded ? connector.disconnect : connector.stopImport}
    />
  ) : (
    <Button variant="outline" onClick={() => handleDisconnect()} disabled={isPending}>
      Disconnect
    </Button>
  )
  const row = (
    <Row
      label={connector.label}
      description={describe(connector, status, importWithoutConnection)}
      stackTrailing={connector.stackButtons && connect !== null && letGoControl !== null}
      trailing={
        connect && letGoControl ? (
          <div className="flex flex-wrap justify-end gap-2">
            {connect}
            {letGoControl}
          </div>
        ) : (
          (connect ?? letGoControl)
        )
      }
    />
  )
  if (connector.afterDisconnect === undefined) return row
  // The status line is there before its words, so a screen reader hears them arrive.
  return (
    <div>
      {row}
      <div role="status" className="text-muted-foreground text-sm">
        {letGo && !connected ? <p className="pb-3">{connector.afterDisconnect}</p> : null}
      </div>
    </div>
  )
}

interface DisconnectWithImportProps {
  readonly onDisconnect: (imported: ImportDisconnectMode) => void
  readonly disabled: boolean
  readonly copy: DisconnectCopy
}

/** Disconnect, or stop the import, for a person importing events: keep (the default) or remove its events. */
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
        <Button variant="outline" disabled={disabled}>
          {copy.trigger}
        </Button>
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
                  Events you marked fixed, or that already happened, stay.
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
