'use client'
import { useId, useState } from 'react'
import { SIGN_IN_CODE_PATH } from '@/lib/login-callback'
import { Button, Input } from '@/lib/ui'
import { askForSignInCode } from '@/server/actions/sign-in-email'
import { useStep } from './use-sign-in-step'

interface EmailSignInProps {
  /** Where signing in leads: a path the server has checked. */
  readonly target: string
  /** The address of someone who is only asked to sign in again. */
  readonly email?: string
}

/**
 * Asks for an address to send a sign-in code to (docs/agents/auth-and-google.md).
 * The field has no `name`: sent before this runs in the browser, the form is a
 * GET, and a named field would put the address in the URL.
 */
export function EmailSignIn({ target, email = '' }: EmailSignInProps): React.JSX.Element {
  const { busy, error, attempt, leaveFor, clearError } = useStep()
  const [address, setAddress] = useState(email)
  const fieldId = useId()
  const errorId = useId()

  function submit(event: React.FormEvent): void {
    event.preventDefault()
    attempt(
      () => askForSignInCode(address, target),
      () => leaveFor(SIGN_IN_CODE_PATH),
    )
  }

  return (
    <form className="flex w-full flex-col gap-2" onSubmit={submit}>
      <label htmlFor={fieldId} className="text-foreground text-sm font-medium">
        Email address
      </label>
      <Input
        id={fieldId}
        type="email"
        className="min-h-11"
        required
        autoComplete="email"
        value={address}
        aria-invalid={error !== null}
        aria-describedby={error === null ? undefined : errorId}
        onChange={(event) => {
          setAddress(event.target.value)
          clearError()
        }}
      />
      {error !== null && (
        <p id={errorId} role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}
      <Button type="submit" variant="outline" className="min-h-11 w-full" disabled={busy}>
        Email me a code
      </Button>
    </form>
  )
}
