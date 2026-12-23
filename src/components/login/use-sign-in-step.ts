'use client'
import { useState, useTransition } from 'react'
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser'
import { noticeActionError } from '@/lib/action-error-notice'
import { answerWithPasskey } from '@/lib/passkey-browser'
import { useLeaving } from '@/lib/use-leaving'

interface Failed {
  readonly error: string
  /** The session is gone: only signing in again helps. */
  readonly ended?: true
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
  readonly ended: boolean
  /** Runs one try; passing it opens `target`. */
  readonly attempt: (run: () => Promise<StepResult>) => void
  readonly clearError: () => void
}

const FAILED = 'Something went wrong. Try again.'

/** One step of signing in: its try, what to say when it fails, and where passing it leads. */
export function useSignInStep(target: string): SignInStep {
  const [failed, setFailed] = useState<Failed | null>(null)
  const [trying, startTransition] = useTransition()
  const { leaving, leaveFor } = useLeaving()

  function attempt(run: () => Promise<StepResult>): void {
    setFailed(null)
    startTransition(async () => {
      try {
        const result = await run()
        // A full load, so nothing rendered before the step stays on screen.
        if ('passed' in result) leaveFor(target)
        else setFailed(result)
      } catch (caught) {
        if (!noticeActionError(caught)) setFailed({ error: FAILED })
      }
    })
  }

  return {
    busy: trying || leaving,
    error: failed?.error ?? null,
    ended: failed?.ended === true,
    attempt,
    clearError: () => setFailed(null),
  }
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
