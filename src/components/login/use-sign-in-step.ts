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

interface StepState {
  readonly busy: boolean
  readonly error: string | null
  readonly ended: boolean
  readonly clearError: () => void
}

export interface Step extends StepState {
  /** Runs one try; `onDone` gets what it gave, unless that was a refusal: `onRefused`, if the session still stands. */
  readonly attempt: <T extends object>(
    run: () => Promise<T | Failed>,
    onDone: (result: T) => void,
    onRefused?: () => void,
  ) => void
  /** A full load, so nothing rendered before the step stays on screen. */
  readonly leaveFor: (address: string) => void
}

export interface SignInStep extends StepState {
  /** Runs one try; passing it opens `target`. */
  readonly attempt: (run: () => Promise<StepResult>) => void
}

const FAILED = 'Something went wrong. Try again.'

/** One step on the way in: its try, and what to say when it fails. */
export function useStep(): Step {
  const [failed, setFailed] = useState<Failed | null>(null)
  const [trying, startTransition] = useTransition()
  const { leaving, leaveFor } = useLeaving()

  const attempt: Step['attempt'] = (run, onDone, onRefused) => {
    setFailed(null)
    startTransition(async () => {
      try {
        const result = await run()
        if ('error' in result) {
          setFailed(result)
          if (result.ended !== true) onRefused?.()
        } else onDone(result)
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
    leaveFor,
    clearError: () => setFailed(null),
  }
}

/** One step of signing in: passing it leads to `target`. */
export function useSignInStep(target: string): SignInStep {
  const { attempt, leaveFor, ...state } = useStep()
  return { ...state, attempt: (run) => attempt(run, () => leaveFor(target)) }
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
