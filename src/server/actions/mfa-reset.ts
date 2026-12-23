'use server'

import { openSession } from '@/auth'
import { deviceLabel } from '@/lib/device-label'
import { logger } from '@/lib/logger'
import { errorName } from '@/lib/log-error'
import { UNAVAILABLE_MESSAGE, type RateLimitOutcome } from '@/lib/rate-limit-guard'
import type { OpenSession } from '@/server/auth/session'
import { revokeForgotten } from '@/server/connections/forget'
import { disconnectImport } from '@/server/google-import/manage'
import { securityActor, setUpOwes, type ConfirmFirst, type Refusal } from '@/server/mfa/actor'
import { checkEmailCode, issueEmailCode, type EmailCodePurpose } from '@/server/mfa/email-code'
import { cancelLinkLimit, codeLimit, emailLimit } from '@/server/mfa/limits'
import {
  addresseeOf,
  canReset,
  pushReset,
  sendCode,
  tellCancelled,
  tellFinished,
  warnOfReset,
} from '@/server/mfa/reset-notices'
import {
  cancelFromDevice,
  cancelWithToken,
  dropUnstartedReset,
  finishReset,
  isReady,
  openResetOf,
  prepareReset,
  readyAfter,
  resetNeedsGoogle,
  startReset,
} from '@/server/mfa/reset'
import { passEmail, type Accepting } from '@/server/mfa/statements'
import { randomToken } from '@/server/oauth/crypto'
import { headers } from 'next/headers'
import { after } from 'next/server'
import { z } from 'zod'

// Resetting a lost second step (docs/agents/mfa.md). Starting and finishing one
// need a session that passed everything but the second step; cancelling needs a
// device that passed it, or the secret from the warning email. Every one of
// them says itself who may call it.

const SECURITY_PAGE = '/settings/security'
const MAX_LENGTH = 64

interface Failed {
  readonly error: string
  /** The session is gone, or no longer owes anything: only signing in again helps. */
  readonly ended?: true
}
interface Done {
  readonly done: true
}

const DONE: Done = { done: true }
const SIGNED_OUT: Failed = { error: 'Your sign-in ended. Sign in again.', ended: true }
const WAITING: Failed = { error: 'The wait is not over yet.' }
const NOT_SENT: Failed = { error: 'The email could not be sent. Try again in a few minutes.' }
/** Opened by an emailed code: the mailbox alone must not take a second step away. */
const GOOGLE_FIRST: Failed = { error: 'Sign in with Google to do this.' }
const WRONG_CODE: Failed = {
  error: 'That code did not work. Type the newest one, or ask for another.',
}
const LINK_ONLY: Failed = {
  error:
    'It could not be cancelled from here. Use the link in the email we sent you, or sign out and in again with your second step.',
}
const ALREADY_OVER: Failed = {
  error: 'That reset is already over: it was cancelled, finished or ran out.',
}
/** The link works from the moment the warning is sent, before the wait has started. */
const STOPPED: Failed = { error: 'This reset was cancelled with the link in the email.' }
const CUT_SHORT: Failed = {
  error:
    'Part of this link is missing, so nothing was cancelled. Copy the whole link from the email.',
}
const REFUSED: Readonly<Record<Exclude<RateLimitOutcome, 'ok'>, Failed>> = {
  limited: { error: 'Too many tries. Wait a while and try again.' },
  unavailable: { error: UNAVAILABLE_MESSAGE },
}

const SENDING_MS = 60_000
const typedSchema = z.string().max(MAX_LENGTH)

/** Emails a code: to start a reset, or to finish the one whose wait is over. */
export async function emailResetCode(): Promise<Done | Failed> {
  const session = await owingSession()
  if (session === null) return SIGNED_OUT
  if (!canReset(session)) return NOT_SENT
  const reset = await openResetOf(session.user.id)
  if (reset !== null && !isReady(reset)) return WAITING
  return mailCode(session, reset === null ? 'reset-start' : 'reset-finish')
}

/** Emails the code that the set-up page asks for after a reset. */
export async function emailSetUpCode(): Promise<Done | Failed> {
  const session = await settingUpSession()
  if (session === null) return SIGNED_OUT
  return canReset(session) ? mailCode(session, 'set-up') : NOT_SENT
}

/** Takes that code: from here on this session may add a second step. */
export async function proveSetUpEmail(code: unknown): Promise<Done | Failed> {
  const session = await settingUpSession()
  if (session === null) return SIGNED_OUT
  const spent = await typedCode(session, 'set-up', code)
  if ('error' in spent) return spent
  return (await passEmail(spent.accepting, session.id)) ? DONE : WRONG_CODE
}

/** Starts the wait, once its warning is on its way. Without one, no reset starts. */
export async function beginReset(code: unknown): Promise<Done | Failed> {
  const session = await owingSession()
  if (session === null) return SIGNED_OUT
  const spent = await typedCode(session, 'reset-start', code)
  if ('error' in spent) return spent
  const { id: userId } = session.user
  const cancelToken = randomToken()
  const id = await prepareReset(userId, spent.accepting, cancelToken)
  if (id === null) return WRONG_CODE
  const to = await addresseeOf(userId)
  // The wait starts once this is on its way, so a minute is allowed for that.
  const readyAt = readyAfter(new Date(Date.now() + SENDING_MS))
  if (!(await warnOfReset(to, id, readyAt, cancelToken))) {
    await dropUnstartedReset(id)
    return NOT_SENT
  }
  const reset = await startReset(id)
  if (reset === null) return STOPPED
  inBackground(userId, () => pushReset(userId, reset, to.timeZone))
  return DONE
}

/**
 * Takes the second step away once the wait is over. Every device is signed out,
 * this one too, so what is left to do is to sign in and set a new one up.
 */
export async function completeReset(code: unknown): Promise<Done | Failed> {
  const session = await owingSession()
  if (session === null) return SIGNED_OUT
  const spent = await typedCode(session, 'reset-finish', code)
  if ('error' in spent) return spent
  const { id: userId, email } = session.user
  const finished = await finishReset(userId, spent.accepting)
  if (finished === null) return WRONG_CODE
  inBackground(userId, () => tellFinished(email, finished.id))
  inBackground(userId, () => revokeForgotten(userId, finished.forgotten))
  inBackground(userId, () => disconnectImport(userId, 'keep', new Date()))
  return DONE
}

interface ResetNotice {
  /** ISO instants. */
  readonly readyAt: string
  readonly lapsesAt: string
  /** False when only the emailed link can still cancel it. */
  readonly cancelHere: boolean
}

/** The reset running against the signed-in person, for the notice on every page. */
export async function fetchMyReset(): Promise<ResetNotice | null> {
  const { session, pending } = await openSession()
  // With no second step passed there is none to reset.
  if (session === null || pending || session.mfaPassedAt === null) return null
  const reset = await openResetOf(session.user.id)
  if (reset === null) return null
  return {
    readyAt: reset.readyAt.toISOString(),
    lapsesAt: reset.lapsesAt.toISOString(),
    cancelHere: reset.deviceCancelAllowed,
  }
}

/** Cancels from a device that passed its second step a moment ago. */
export async function cancelMyReset(): Promise<Done | Refusal | ConfirmFirst> {
  const actor = await securityActor(SECURITY_PAGE)
  if (!('user' in actor)) return actor
  const { id: userId } = actor.user
  const cancelled = await cancelFromDevice(userId, actor.id)
  if (cancelled === null) return (await openResetOf(userId)) === null ? ALREADY_OVER : LINK_ONLY
  const device = deviceLabel((await headers()).get('user-agent'))
  inBackground(userId, () => tellCancelled(userId, cancelled, { device }))
  return DONE
}

/** Cancels with the secret from the warning email. Anyone holding it may, signed in or not. */
export async function cancelResetByLink(token: unknown): Promise<Done | Failed> {
  const limit = await cancelLinkLimit()
  if (limit !== 'ok') return REFUSED[limit]
  const typed = typedSchema.safeParse(token)
  if (typed.data === '') return CUT_SHORT
  const cancelled = typed.success ? await cancelWithToken(typed.data) : null
  if (cancelled === null) {
    return { error: 'This link no longer works. The reset was cancelled, finished or ran out.' }
  }
  inBackground(cancelled.userId, () => tellCancelled(cancelled.userId, cancelled.id, 'link'))
  return DONE
}

/** This browser's session, if all it still owes is the second step. */
async function owingSession(): Promise<OpenSession | null> {
  const { session, pending, mustSetUp } = await openSession()
  return pending && !mustSetUp ? session : null
}

/** This browser's session, if a reset left it nothing but a second step to set up, and it is recent. */
async function settingUpSession(): Promise<OpenSession | null> {
  const { session, mustSetUp } = await openSession()
  return session !== null && mustSetUp && setUpOwes(session) === 'email' ? session : null
}

async function mailCode(session: OpenSession, purpose: EmailCodePurpose): Promise<Done | Failed> {
  if (await resetNeedsGoogle(session)) return GOOGLE_FIRST
  const { id: sessionId, user } = session
  const limit = await emailLimit(user.id)
  if (limit !== 'ok') return REFUSED[limit]
  const issued = await issueEmailCode({ userId: user.id, sessionId, purpose })
  return (await sendCode(user.email, purpose, issued)) ? DONE : NOT_SENT
}

interface Typed {
  readonly accepting: Accepting
}

/** Every use of a code comes through here. Counts the try before the code is looked at, so it costs the same whatever was typed. */
async function typedCode(
  session: OpenSession,
  purpose: EmailCodePurpose,
  code: unknown,
): Promise<Typed | Failed> {
  if (await resetNeedsGoogle(session)) return GOOGLE_FIRST
  const { id: sessionId, user } = session
  const limit = await codeLimit('email', sessionId)
  if (limit !== 'ok') return REFUSED[limit]
  const typed = typedSchema.safeParse(code)
  const accepting = typed.success
    ? await checkEmailCode({ userId: user.id, sessionId, purpose }, typed.data)
    : null
  return accepting === null ? WRONG_CODE : { accepting }
}

/** After the answer: what has already happened stands, whether or not this works. */
function inBackground(userId: string, run: () => Promise<unknown>): void {
  after(async () => {
    try {
      await run()
    } catch (error) {
      logger.error({ userId, errorName: errorName(error) }, 'A step after a reset failed')
    }
  })
}
