'use server'

import { cookies } from 'next/headers'
import { z } from 'zod'
import { openEmailSession } from '@/auth'
import { errorName } from '@/lib/log-error'
import { logger } from '@/lib/logger'
import { loginCallbackTarget } from '@/lib/login-callback'
import { UNAVAILABLE_MESSAGE, type RateLimitOutcome } from '@/lib/rate-limit-guard'
import { signInAddress } from '@/lib/sign-in-address'
import { issueSignInCode, spendSignInCode, withdrawSignInCode } from '@/server/auth/sign-in-code'
import {
  openSignInTicket,
  sealSignInTicket,
  SIGN_IN_COOKIE,
  SIGN_IN_COOKIE_OPTIONS,
  SIGNED_IN_COOKIE_OPTIONS,
  SIGNED_IN_MARK,
  type SignInTicket,
} from '@/server/auth/sign-in-code-cookie'
import { signInCodeEmail } from '@/server/auth/sign-in-email-text'
import { emailIsOn, sendEmail } from '@/server/email/send'
import { codeLimit, signInEmailLimit } from '@/server/mfa/limits'

// Signing in with an emailed code (docs/agents/auth-and-google.md). Nobody is
// signed in yet, so these take no identity: the address counts for nothing until
// its code is typed in the browser that asked. Asking never looks an account
// up, so neither the answer nor its timing says whether there is one.

interface Failed {
  readonly error: string
  /** There is no code to type any more: ask again from the start. */
  readonly ended?: true
  /** The account signs in with Google: offer that here. */
  readonly google?: true
}

interface Done {
  readonly done: true
}

interface SignedIn extends Done {
  readonly to: string
}

const DONE: Done = { done: true }
const NOT_SENT: Failed = { error: 'The email could not be sent. Try again in a few minutes.' }
const NOT_AN_ADDRESS: Failed = { error: 'Type your email address, like name@example.com.' }
const ENDED: Failed = { error: 'That code has ended. Ask for a new one.', ended: true }
const WRONG_CODE: Failed = {
  error: 'That code did not work. Type the newest one, or ask for another.',
}
const NOT_SIGNED_IN: Failed = {
  error: 'We could not sign you in. Ask for another code and try again.',
}
const USE_GOOGLE: Failed = {
  error: 'This address belongs to an account that signs in with Google. Continue with Google.',
  google: true,
}
const REFUSED: Readonly<Record<Exclude<RateLimitOutcome, 'ok'>, Failed>> = {
  limited: { error: 'Too many tries. Wait a while and try again.' },
  unavailable: { error: UNAVAILABLE_MESSAGE },
}

const MS_PER_SECOND = 1000
const MAX_TYPED_LENGTH = 64
const typedCode = z.string().max(MAX_TYPED_LENGTH)
const callback = z.string().optional().catch(undefined)

const nowSeconds = (): number => Math.floor(Date.now() / MS_PER_SECOND)

async function heldTicket(): Promise<SignInTicket | null> {
  return openSignInTicket((await cookies()).get(SIGN_IN_COOKIE)?.value, nowSeconds())
}

async function mailCode(email: string, returnTo: string): Promise<Done | Failed> {
  if (!emailIsOn()) return NOT_SENT
  const limit = await signInEmailLimit(email)
  if (limit !== 'ok') return REFUSED[limit]
  const issued = await issueSignInCode(email)
  if (!(await sendEmail(signInCodeEmail(email, issued)))) {
    await withdrawSignInCode(issued.id)
    return NOT_SENT
  }
  const ticket = sealSignInTicket({ id: issued.id, email, returnTo }, nowSeconds())
  ;(await cookies()).set(SIGN_IN_COOKIE, ticket, SIGN_IN_COOKIE_OPTIONS)
  return DONE
}

/** Emails a code to an address, whoever it belongs to, and ties it to this browser. */
export async function askForSignInCode(
  address: string,
  callbackUrl: string,
): Promise<Done | Failed> {
  const email = signInAddress.safeParse(address)
  if (!email.success) return NOT_AN_ADDRESS
  return mailCode(email.data, loginCallbackTarget(callback.parse(callbackUrl)))
}

/** The same again for the address this browser asked with; the earlier code then stops working. */
export async function sendSignInCodeAgain(): Promise<Done | Failed> {
  const ticket = await heldTicket()
  if (ticket === null) return ENDED
  const sent = await mailCode(ticket.email, loginCallbackTarget(ticket.returnTo))
  if ('error' in sent) return sent
  try {
    await withdrawSignInCode(ticket.id)
  } catch (error) {
    // Its ticket is gone from this browser, so it ends by itself all the same.
    logger.error({ err: errorName(error) }, 'an earlier sign-in code was not withdrawn')
  }
  return sent
}

/** Signs in with the code this browser asked for. A second step may still be to pass. */
export async function signInWithEmailedCode(code: string): Promise<SignedIn | Failed> {
  if (!emailIsOn()) return REFUSED.unavailable
  const ticket = await heldTicket()
  if (ticket === null) return ENDED
  const limit = await codeLimit('sign-in', ticket.id)
  if (limit !== 'ok') return REFUSED[limit]
  const typed = typedCode.safeParse(code)
  if (!typed.success || !(await spendSignInCode(ticket, typed.data))) return WRONG_CODE
  try {
    if (!(await openEmailSession(ticket.email))) return USE_GOOGLE
  } catch {
    // Reported where it happened. The ticket stays, so another code can be sent.
    return NOT_SIGNED_IN
  }
  ;(await cookies()).set(SIGN_IN_COOKIE, SIGNED_IN_MARK, SIGNED_IN_COOKIE_OPTIONS)
  return { done: true, to: loginCallbackTarget(ticket.returnTo) }
}
