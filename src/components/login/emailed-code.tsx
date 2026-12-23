'use client'
import { useId, useRef, useState } from 'react'
import { LOGIN_PATH } from '@/lib/login-callback'
import { Button, Input } from '@/lib/ui'
import { useStep, type Step } from './use-sign-in-step'

interface Done {
  readonly done: true
}

interface Failed {
  readonly error: string
  /** The session is gone: only signing in again helps. */
  readonly ended?: true
}

interface EmailedCodeProps {
  /** Emails a code. */
  readonly send: () => Promise<Done | Failed>
  /** Takes the code that was typed. */
  readonly check: (code: string) => Promise<Done | Failed>
  readonly submitLabel: string
  readonly destructive?: boolean
  readonly onAccepted: (leaveFor: Step['leaveFor']) => void
  /** A refusal with the session still standing: the page may be about something else by now. */
  readonly onRefused: () => void
}

const MAX_CODE_LENGTH = 64

/** Asks for a code by email, then for the code. */
export function EmailedCode({
  send,
  check,
  submitLabel,
  destructive = false,
  onAccepted,
  onRefused,
}: EmailedCodeProps): React.JSX.Element {
  const { busy, error, ended, attempt, leaveFor, clearError } = useStep()
  const [asked, setAsked] = useState(false)
  const [code, setCode] = useState('')
  const [sentAgain, setSentAgain] = useState(false)
  const field = useRef<HTMLInputElement>(null)
  const fieldId = useId()
  const errorId = useId()

  function ask(): void {
    setSentAgain(false)
    attempt(
      send,
      () => {
        setCode('')
        setSentAgain(asked)
        setAsked(true)
        field.current?.focus()
      },
      onRefused,
    )
  }

  function submit(event: React.FormEvent): void {
    event.preventDefault()
    setSentAgain(false)
    attempt(
      () => check(code),
      () => onAccepted(leaveFor),
      onRefused,
    )
  }

  return (
    <div className="flex w-full flex-col gap-4">
      {asked ? (
        <form className="flex w-full flex-col gap-2" onSubmit={submit}>
          <label htmlFor={fieldId} className="text-foreground text-sm font-medium">
            Code from your email
          </label>
          <Input
            ref={field}
            id={fieldId}
            className="min-h-11 font-mono"
            autoFocus
            required
            maxLength={MAX_CODE_LENGTH}
            autoComplete="one-time-code"
            inputMode="numeric"
            spellCheck={false}
            value={code}
            aria-invalid={error !== null}
            aria-describedby={error === null ? undefined : errorId}
            onChange={(event) => {
              setCode(event.target.value)
              clearError()
            }}
          />
          <Button
            type="submit"
            variant={destructive ? 'destructive' : 'default'}
            className="min-h-11 w-full"
            disabled={busy}
          >
            {submitLabel}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="min-h-11 w-full"
            disabled={busy}
            onClick={ask}
          >
            Send another code
          </Button>
        </form>
      ) : (
        <Button type="button" className="min-h-11 w-full" disabled={busy} onClick={ask}>
          Email me a code
        </Button>
      )}
      {asked && (
        <p role="status" className="text-foreground text-sm empty:hidden">
          {sentAgain && 'We sent a new code. The earlier one no longer works.'}
        </p>
      )}
      {error !== null && (
        <p id={errorId} role="alert" className="text-destructive-text text-sm">
          {error}
        </p>
      )}
      {ended && (
        <Button asChild variant="outline" className="min-h-11 w-full">
          <a href={LOGIN_PATH}>Sign in again</a>
        </Button>
      )}
    </div>
  )
}
