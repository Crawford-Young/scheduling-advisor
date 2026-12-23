'use client'
import * as React from 'react'
import { KeyRound } from 'lucide-react'
import { Button } from '@/lib/ui'
import { askForPasskey, signInWithPasskey } from '@/server/actions/sign-in-mfa'
import { passkeyRound, useSignInStep } from './use-sign-in-step'

interface PasskeySignInProps {
  /** Where signing in leads: a path the server has checked. */
  readonly target: string
}

/** Signs in with a passkey alone: it is two factors by itself (docs/agents/mfa.md). */
export function PasskeySignIn({ target }: PasskeySignInProps): React.JSX.Element {
  const { busy, error, attempt } = useSignInStep(target)
  return (
    <div className="flex w-full flex-col items-center gap-2">
      <Button
        type="button"
        variant="ghost"
        className="min-h-11 w-full gap-2"
        disabled={busy}
        onClick={() => attempt(() => passkeyRound(askForPasskey, signInWithPasskey))}
      >
        <KeyRound className="size-4" aria-hidden="true" />
        Sign in with a passkey
      </Button>
      {error !== null && (
        <p role="alert" className="text-destructive-text text-center text-sm">
          {error}
        </p>
      )}
    </div>
  )
}
