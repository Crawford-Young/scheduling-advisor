'use server'

import { openPasskeySession, openSession } from '@/auth'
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
import { spendRecoveryCode } from '@/server/mfa/statements'
import type { PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/server'
import { z } from 'zod'

// Signing in with a passkey, and passing the second step (docs/agents/mfa.md).
// Reached without a full session, so each action says itself who may call it:
// the first two anyone, the rest a browser whose session is open. The client
// then goes to the page it was given; nothing here takes an address.

const MAX_CODE_LENGTH = 64
const PASSKEY_REFUSED =
  'That passkey did not work. It may have been removed from your account, so try another way in.'
const CODE_REFUSED: Readonly<Record<TypedCode, string>> = {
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
  const passed = owner !== null && (await openPasskeySession(owner))
  return passed ? { passed } : { error: PASSKEY_REFUSED }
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
  const session = await mine()
  if (session === null) return SIGNED_OUT
  const limit = await passkeyLimit()
  if (limit !== 'ok') return REFUSED[limit]
  const parsed = passkeyAnswerSchema.safeParse(answer)
  const passed =
    parsed.success && (await finishPasskeyCheck(session.user.id, session.id, parsed.data))
  return passed ? { passed } : { error: PASSKEY_REFUSED }
}

export async function passWithCode(code: unknown): Promise<Passed | Failed> {
  return passWith('authenticator', acceptAuthenticatorCode, code)
}

export async function passWithRecoveryCode(code: unknown): Promise<Passed | Failed> {
  return passWith('recovery', spendRecoveryCode, code)
}

async function passWith(
  kind: TypedCode,
  accept: (userId: string, sessionId: string, typed: string) => Promise<boolean>,
  code: unknown,
): Promise<Passed | Failed> {
  const session = await mine()
  if (session === null) return SIGNED_OUT
  // Before the code is even looked at, so a try costs the same whatever was typed.
  const limit = await codeLimit(kind, session.user.id)
  if (limit !== 'ok') return REFUSED[limit]
  const typed = z.string().max(MAX_CODE_LENGTH).safeParse(code)
  const passed = typed.success && (await accept(session.user.id, session.id, typed.data))
  return passed ? { passed } : { error: CODE_REFUSED[kind] }
}

/** This browser's session, whether or not its second step was passed. */
async function mine(): Promise<OpenSession | null> {
  return (await openSession()).session
}
