'use client'
import * as React from 'react'
import { useId, useState } from 'react'
import { DIALOG_GUTTER_CLASS } from '@/lib/dialog-gutter'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Input,
  toast,
} from '@/lib/ui'
import {
  addAuthenticator,
  deleteAuthenticator,
  startAddingAuthenticator,
} from '@/server/actions/security'
import type { AuthenticatorSetup as Setup, QrCode } from '@/server/mfa/authenticator'
import { ConfirmButton } from './confirm-button'
import { RecoveryCodesDialog } from './recovery-codes-dialog'
import { useSecurityChange } from './use-security-change'

interface AuthenticatorSetupProps {
  /** "Set up Dec 1, 2026", in the viewer's zone, or null when there is none. */
  readonly detail: string | null
  /** What removing it means, said before it goes. Without it, none can be removed here. */
  readonly removal?: string
}

/** Blank modules around the code, so a camera finds its edge. */
const QUIET_ZONE = 4
const GROUP_LENGTH = 4

/** In fours, as apps show it: easier to type and to check. */
const inGroups = (secret: string): string =>
  secret.replace(new RegExp(`.{${GROUP_LENGTH}}(?=.)`, 'g'), '$& ')

export function AuthenticatorSetup({
  detail,
  removal,
}: AuthenticatorSetupProps): React.JSX.Element {
  const { busy, change, anchor, focusAnchor } = useSecurityChange()
  const [setup, setSetup] = useState<Setup | null>(null)
  const [codes, setCodes] = useState<readonly string[] | null>(null)

  function added(recoveryCodes: readonly string[] | null): void {
    setSetup(null)
    setCodes(recoveryCodes)
    toast.success('Authenticator app added.')
  }

  return (
    <div className="space-y-2">
      {detail !== null && <p className="text-foreground text-sm">{detail}</p>}
      <div className="flex flex-wrap gap-2">
        <Button
          ref={anchor}
          type="button"
          variant="outline"
          className="min-h-11"
          disabled={busy}
          onClick={() => change(startAddingAuthenticator, setSetup)}
        >
          {detail === null ? 'Set up an app' : 'Move to another app'}
        </Button>
        {detail !== null && removal !== undefined && (
          <ConfirmButton
            action="Remove"
            label="Remove authenticator app"
            title="Remove your authenticator app?"
            description={removal}
            disabled={busy}
            onConfirm={() =>
              change(deleteAuthenticator, () => void toast.success('Authenticator app removed.'))
            }
          />
        )}
      </div>
      {setup !== null && (
        <SetupDialog
          setup={setup}
          onAdded={added}
          onClose={() => setSetup(null)}
          returnFocus={focusAnchor}
        />
      )}
      {codes !== null && (
        <RecoveryCodesDialog
          codes={codes}
          onClose={() => setCodes(null)}
          returnFocus={focusAnchor}
        />
      )}
    </div>
  )
}

interface SetupDialogProps {
  readonly setup: Setup
  readonly onAdded: (recoveryCodes: readonly string[] | null) => void
  readonly onClose: () => void
  /** Where focus goes once it has closed. */
  readonly returnFocus: () => void
}

function SetupDialog({
  setup,
  onAdded,
  onClose,
  returnFocus,
}: SetupDialogProps): React.JSX.Element {
  const { busy, change } = useSecurityChange()
  const [code, setCode] = useState('')
  const [error, setError] = useState<string | null>(null)
  const fieldId = useId()
  const errorId = useId()

  function submit(event: React.FormEvent): void {
    event.preventDefault()
    setError(null)
    change(
      () => addAuthenticator(code),
      ({ recoveryCodes }) => onAdded(recoveryCodes),
      setError,
    )
  }

  async function copyKey(): Promise<void> {
    try {
      await navigator.clipboard.writeText(setup.secret)
      toast.success('Key copied.')
    } catch {
      toast.error('Could not copy. Type the key in instead.')
    }
  }

  return (
    <Dialog open onOpenChange={onClose}>
      <DialogContent
        className={DIALOG_GUTTER_CLASS}
        // Going to the app and back often ends in a press outside: it must not start this over.
        onInteractOutside={(event) => event.preventDefault()}
        onCloseAutoFocus={returnFocus}
      >
        <form onSubmit={submit} className="space-y-4">
          <DialogHeader>
            <DialogTitle>Set up an authenticator app</DialogTitle>
            <DialogDescription>
              Scan this with the app, or type the key in, then enter the code it shows.
            </DialogDescription>
          </DialogHeader>
          <QrImage qr={setup.qr} />
          <p className="text-muted-foreground text-center text-sm">
            {'Key: '}
            <code className="text-foreground font-mono break-words">{inGroups(setup.secret)}</code>
          </p>
          <div className="flex flex-wrap justify-center gap-2">
            <Button type="button" variant="outline" className="min-h-11" onClick={copyKey}>
              Copy key
            </Button>
            {/* On a phone the app is on this same screen, where no camera can see the code. */}
            <Button asChild variant="outline" className="min-h-11 md:hidden">
              <a href={setup.link}>Open in your app</a>
            </Button>
          </div>
          <div className="space-y-1.5">
            <label htmlFor={fieldId} className="text-foreground text-sm font-medium">
              Code from the app
            </label>
            <Input
              id={fieldId}
              className="min-h-11 font-mono"
              required
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              aria-invalid={error !== null}
              aria-describedby={error === null ? undefined : errorId}
              onChange={(event) => setCode(event.target.value)}
            />
            {error !== null && (
              <p id={errorId} role="alert" className="text-destructive-text text-sm">
                {error}
              </p>
            )}
          </div>
          <DialogFooter className="gap-2">
            <Button type="button" variant="outline" className="min-h-11" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" className="min-h-11" disabled={busy}>
              Turn on
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** Dark on white in both themes: many cameras cannot read it the other way round. */
function QrImage({ qr }: { readonly qr: QrCode }): React.JSX.Element {
  const span = qr.size + 2 * QUIET_ZONE
  return (
    <svg
      role="img"
      aria-label="QR code for your authenticator app"
      viewBox={`${-QUIET_ZONE} ${-QUIET_ZONE} ${span} ${span}`}
      shapeRendering="crispEdges"
      className="mx-auto size-48 rounded-md bg-white"
    >
      <path d={qr.path} fill="black" />
    </svg>
  )
}
