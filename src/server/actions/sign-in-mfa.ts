'use server'

import { openPasskeySession, openSession } from '@/auth'
import { deviceLabel } from '@/lib/device-label'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { UNAVAILABLE_MESSAGE, type RateLimitOutcome } from '@/lib/rate-limit-guard'
import { passkeyAnswerSchema } from '@/lib/schemas/passkey'
import type { OpenSession } from '@/server/auth/session'
import { acceptAuthenticatorCode } from '@/server/mfa/authenticator'
import { codeLimit, passkeyLimit, type TypedCode } from '@/server/mfa/limits'
import {
  finishPasskeyCheck,
  finishPasskeySignIn,
  startPasskeyCheck,
  startPasskeySignIn,
} from '@/server/mfa/passkeys'
import { cancelBySigningIn } from '@/server/mfa/reset'
import { tellCancelled } from '@/server/mfa/reset-notices'
import { spendRecoveryCode } from '@/server/mfa/statements'
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server'
import { headers } from 'next/headers'
import { after } from 'next/server'
import { z } from 'zod'

// Signing in with a passkey, and passing the second step (docs/agents/mfa.md).
// Reached without a full session, so each action says itself who may call it:
// the first two anyone, the rest a browser whose session is open. The client
// then goes to the page it was given; nothing here takes an address.

type SecondStepCode = Exclude<TypedCode, 'email' | 'sign-in'>

const MAX_CODE_LENGTH = 64
const PASSKEY_REFUSED =
  'That passkey did not work. It may have been removed from your account, so try another way in.'
const CODE_REFUSED: Readonly<Record<SecondStepCode, string>> = {
  authenticator: 'That code did not work. Type the newest one from the app.',
  recovery: 'That recovery code did not work. Each one works once.',
}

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

const SIGNED_OUT: Failed = { error: 'Your sign-in ended. Sign in again.', ended: true }
const REFUSED: Readonly<Record<Exclude<RateLimitOutcome, 'ok'>, Failed>> = {
  limited: { error: 'Too many tries. Wait a few minutes and try again.' },
  unavailable: { error: UNAVAILABLE_MESSAGE },
}

/** Asks for any passkey of this site. Anyone may call it. */
export async function askForPasskey(): Promise<Asked | Failed> {
  const limit = await passkeyLimit()
  if (limit !== 'ok') return REFUSED[limit]
  return { options: await startPasskeySignIn() }
}

/** Signs in whoever owns the passkey that answered. */
export async function signInWithPasskey(answer: unknown): Promise<Passed | Failed> {
  const limit = await passkeyLimit()
  if (limit !== 'ok') return REFUSED[limit]
  const parsed = passkeyAnswerSchema.safeParse(answer)
  const owner = parsed.success ? await finishPasskeySignIn(parsed.data) : null
  if (owner === null || !(await openPasskeySession(owner))) return { error: PASSKEY_REFUSED }
  await stopReset(owner.userId)
  return { passed: true }
}

/** Asks for one of this person's own passkeys. */
export async function askForMyPasskey(): Promise<Asked | Failed> {
  const session = await mine()
  if (session === null) return SIGNED_OUT
  const limit = await passkeyLimit()
  if (limit !== 'ok') return REFUSED[limit]
  const options = await startPasskeyCheck(session.user.id)
  return options === null ? { error: PASSKEY_REFUSED } : { options }
}

export async function passWithPasskey(answer: unknown): Promise<Passed | Failed> {
  const { session, pending } = await openSession()
  if (session === null) return SIGNED_OUT
  const limit = await passkeyLimit()
  if (limit !== 'ok') return REFUSED[limit]
  const parsed = passkeyAnswerSchema.safeParse(answer)
  const passed =
    parsed.success && (await finishPasskeyCheck(session.user.id, session.id, parsed.data))
  if (!passed) return { error: PASSKEY_REFUSED }
  if (pending) await stopReset(session.user.id)
  return { passed }
}

export async function passWithCode(code: unknown): Promise<Passed | Failed> {
  return passWith('authenticator', acceptAuthenticatorCode, code)
}

export async function passWithRecoveryCode(code: unknown): Promise<Passed | Failed> {
  return passWith('recovery', spendRecoveryCode, code)
}

async function passWith(
  kind: SecondStepCode,
  accept: (userId: string, sessionId: string, typed: string) => Promise<boolean>,
  code: unknown,
): Promise<Passed | Failed> {
  const { session, pending } = await openSession()
  if (session === null) return SIGNED_OUT
  // Before the code is even looked at, so a try costs the same whatever was typed.
  const limit = await codeLimit(kind, session.user.id)
  if (limit !== 'ok') return REFUSED[limit]
  const typed = z.string().max(MAX_CODE_LENGTH).safeParse(code)
  const passed = typed.success && (await accept(session.user.id, session.id, typed.data))
  if (!passed) return { error: CODE_REFUSED[kind] }
  if (pending) await stopReset(session.user.id)
  return { passed }
}

/**
 * Whoever signs in with the second step has not lost it, so a reset running
 * against them stops. They are in either way: a failure here only leaves it
 * running, with its notice on every page.
 */
async function stopReset(userId: string): Promise<void> {
  const device = deviceLabel((await headers()).get('user-agent'))
  await orLog(userId, 'A sign-in could not cancel a reset', async () => {
    const cancelled = await cancelBySigningIn(userId)
    if (cancelled === null) return
    // Nobody waits for an email to be let in.
    after(() =>
      orLog(userId, 'A cancelled reset could not be told', () =>
        tellCancelled(userId, cancelled, { device, signingIn: true }),
      ),
    )
  })
}

async function orLog(userId: string, message: string, run: () => Promise<void>): Promise<void> {
  try {
    await run()
  } catch (error) {
    logger.error({ userId, errorName: errorName(error) }, message)
  }
}

/** This browser's session, whether or not its second step was passed. */
async function mine(): Promise<OpenSession | null> {
  return (await openSession()).session
}
