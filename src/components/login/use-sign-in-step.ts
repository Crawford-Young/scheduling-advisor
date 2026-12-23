'use client'
import { useState, useTransition } from 'react'
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser'
import { noticeActionError } from '@/lib/action-error-notice'
import { answerWithPasskey } from '@/lib/passkey-browser'

interface Failed {
  readonly error: string
}

interface Passed {
  readonly passed: true
}

interface Asked {
  readonly options: PublicKeyCredentialRequestOptionsJSON
}

type StepResult = Passed | Failed
type AskResult = Asked | Failed

export interface SignInStep {
  readonly busy: boolean
  readonly error: string | null
  /** Runs one try; passing it opens `target`. */
  readonly attempt: (run: () => Promise<StepResult>) => void
  readonly clearError: () => void
}

const FAILED = 'Something went wrong. Try again.'

/** One step of signing in: its try, what to say when it fails, and where passing it leads. */
export function useSignInStep(target: string): SignInStep {
  const [error, setError] = useState<string | null>(null)
  const [busy, startTransition] = useTransition()

  function attempt(run: () => Promise<StepResult>): void {
    setError(null)
    startTransition(async () => {
      try {
        const result = await run()
        // A full load, so nothing rendered before the step stays on screen.
        if ('passed' in result) window.location.assign(target)
        else setError(result.error)
      } catch (caught) {
        if (!noticeActionError(caught)) setError(FAILED)
      }
    })
  }

  return { busy, error, attempt, clearError: () => setError(null) }
}

/** Asks the server what to sign, the device to sign it, and the server to check it. */
export async function passkeyRound(
  ask: () => Promise<AskResult>,
  check: (answer: unknown) => Promise<StepResult>,
): Promise<StepResult> {
  const asked = await ask()
  if ('error' in asked) return asked
  const given = await answerWithPasskey(asked.options)
  return 'error' in given ? given : check(given.answer)
}
