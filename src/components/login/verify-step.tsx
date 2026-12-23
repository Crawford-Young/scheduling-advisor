'use client'
import * as React from 'react'
import { useId, useState } from 'react'
import { KeyRound } from 'lucide-react'
import { Button, Input } from '@/lib/ui'
import {
  askForMyPasskey,
  passWithCode,
  passWithPasskey,
  passWithRecoveryCode,
} from '@/server/actions/sign-in-mfa'
import { passkeyRound, useSignInStep } from './use-sign-in-step'

interface VerifyStepProps {
  /** Where passing leads: a path the server has checked. */
  readonly target: string
  readonly hasPasskey: boolean
  readonly hasAuthenticator: boolean
}

const MAX_CODE_LENGTH = 64

/** The second step: a passkey, a code from the authenticator app, or a recovery code. */
export function VerifyStep({
  target,
  hasPasskey,
  hasAuthenticator,
}: VerifyStepProps): React.JSX.Element {
  const { busy, error, attempt, clearError } = useSignInStep(target)
  const [recovering, setRecovering] = useState(false)
  const [code, setCode] = useState('')
  const fieldId = useId()
  const errorId = useId()
  const typing = recovering || hasAuthenticator

  function submit(event: React.FormEvent): void {
    event.preventDefault()
    attempt(() => (recovering ? passWithRecoveryCode(code) : passWithCode(code)))
  }

  function switchCode(): void {
    setRecovering(!recovering)
    setCode('')
    clearError()
  }

  return (
    <div className="flex w-full flex-col gap-4">
      {hasPasskey && !recovering && (
        <Button
          type="button"
          className="min-h-11 w-full gap-2"
          disabled={busy}
          onClick={() => attempt(() => passkeyRound(askForMyPasskey, passWithPasskey))}
        >
          <KeyRound className="size-4" aria-hidden="true" />
          Use your passkey
        </Button>
      )}
      {typing && (
        <form className="flex w-full flex-col gap-2" onSubmit={submit}>
          <label htmlFor={fieldId} className="text-foreground text-sm font-medium">
            {recovering ? 'Recovery code' : 'Code from your authenticator app'}
          </label>
          <Input
            // A new field for the other kind of code, so the phone offers the right keyboard.
            key={String(recovering)}
            id={fieldId}
            className="min-h-11 font-mono"
            autoFocus
            required
            maxLength={MAX_CODE_LENGTH}
            autoComplete={recovering ? 'off' : 'one-time-code'}
            inputMode={recovering ? 'text' : 'numeric'}
            autoCapitalize="characters"
            spellCheck={false}
            value={code}
            aria-invalid={error !== null}
            aria-describedby={error === null ? undefined : errorId}
            onChange={(event) => setCode(event.target.value)}
          />
          <Button
            type="submit"
            variant={hasPasskey && !recovering ? 'outline' : 'default'}
            className="min-h-11 w-full"
            disabled={busy}
          >
            Continue
          </Button>
        </form>
      )}
      {error !== null && (
        <p id={errorId} role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}
      <Button type="button" variant="ghost" className="min-h-11" onClick={switchCode}>
        {recovering ? 'Go back' : 'Use a recovery code'}
      </Button>
    </div>
  )
}
