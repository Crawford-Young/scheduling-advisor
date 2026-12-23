'use client'
import { useId, useState } from 'react'
import Link from 'next/link'
import { LOGIN_PATH, RESET_PATH, VERIFY_PATH } from '@/lib/login-callback'
import { Button, Input } from '@/lib/ui'
import { beginReset, completeReset, emailResetCode } from '@/server/actions/mfa-reset'
import { StepPage } from './step-page'
import { useStep } from './use-sign-in-step'

interface ResetStepProps {
  /** The wait is over, so the code finishes the reset instead of starting it. */
  readonly ready: boolean
  readonly title: string
  readonly intro: string
}

const MAX_CODE_LENGTH = 64

/** The page that asks for the emailed code, to start a reset or to finish one. */
export function ResetStep({ ready, title, intro }: ResetStepProps): React.JSX.Element {
  const { busy, error, ended, attempt, leaveFor, clearError } = useStep()
  const [stage, setStage] = useState<'ask' | 'type' | 'finished'>('ask')
  const [code, setCode] = useState('')
  const fieldId = useId()
  const errorId = useId()

  function send(): void {
    attempt(emailResetCode, () => {
      setCode('')
      setStage('type')
    })
  }

  function submit(event: React.FormEvent): void {
    event.preventDefault()
    if (ready)
      attempt(
        () => completeReset(code),
        () => setStage('finished'),
      )
    else
      attempt(
        () => beginReset(code),
        () => leaveFor(RESET_PATH),
      )
  }

  if (stage === 'finished') {
    return (
      <StepPage
        title="Your second step was removed"
        intro={
          <span role="status">Every device is signed out. Sign in again to set up a new one.</span>
        }
      >
        <Button asChild className="min-h-11 w-full">
          <a href={LOGIN_PATH} autoFocus>
            Sign in again
          </a>
        </Button>
      </StepPage>
    )
  }

  return (
    <StepPage title={title} intro={intro}>
      <div className="flex w-full flex-col gap-4">
        {stage === 'ask' ? (
          <Button type="button" className="min-h-11 w-full" disabled={busy} onClick={send}>
            Email me a code
          </Button>
        ) : (
          <form className="flex w-full flex-col gap-2" onSubmit={submit}>
            <label htmlFor={fieldId} className="text-foreground text-sm font-medium">
              Code from your email
            </label>
            <Input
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
              variant={ready ? 'destructive' : 'default'}
              className="min-h-11 w-full"
              disabled={busy}
            >
              {ready ? 'Finish the reset' : 'Start the reset'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              className="min-h-11 w-full"
              disabled={busy}
              onClick={send}
            >
              Send another code
            </Button>
          </form>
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
      <Button asChild variant="outline" className="min-h-11 w-full">
        <Link href={VERIFY_PATH}>Go back</Link>
      </Button>
    </StepPage>
  )
}
