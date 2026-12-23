import 'server-only'
import { z } from 'zod'
import { env } from '@/env'
import { EMAIL_CODE_MINUTES } from '@/server/emailed-code'
import { openTicket, sealTicket, ticketKey, type TicketKind } from '@/server/signed-ticket'

// The cookie of a browser that asked for a code to sign in with
// (docs/agents/auth-and-google.md). A plain server-only module. The code works
// only beside it, so one read out over the phone or typed into another page
// signs nobody else in. Clear it once the code was accepted.

const SECONDS_PER_MINUTE = 60
const TTL_SECONDS = EMAIL_CODE_MINUTES * SECONDS_PER_MINUTE
const KEY_LABEL = 'cybond sign-in code cookie v1'

export const SIGN_IN_COOKIE = '__Host-cy_sign_in'

export const SIGN_IN_COOKIE_OPTIONS = Object.freeze({
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'lax',
  maxAge: TTL_SECONDS,
} as const)

/**
 * What takes the ticket's place once its code was accepted. Setting a cookie in
 * an action makes Next render the page again at once: finding no cookie, the
 * code page would go back to /login before the browser has left for the target.
 */
export const SIGNED_IN_MARK = 'signed-in'
const MARK_SECONDS = 30

export const SIGNED_IN_COOKIE_OPTIONS = Object.freeze({
  ...SIGN_IN_COOKIE_OPTIONS,
  maxAge: MARK_SECONDS,
} as const)

export interface AskedSignIn {
  /** The code's row. */
  readonly id: string
  readonly email: string
  /** The page of this app to go to: check it again with `loginCallbackTarget` before using it. */
  readonly returnTo: string
}

export interface SignInTicket extends AskedSignIn {
  /** Unix seconds. */
  readonly expiresAt: number
}

const KIND: TicketKind<SignInTicket> = {
  macContext: 'cy_sign_in.v1.',
  schema: z.strictObject({
    id: z.uuid(),
    email: z.email(),
    returnTo: z.string().min(1),
    expiresAt: z.number().int(),
  }),
}

const key = (): Buffer => ticketKey(env.AUTH_SECRET, KEY_LABEL)

export function sealSignInTicket(asked: AskedSignIn, nowSeconds: number): string {
  return sealTicket({ ...asked, expiresAt: nowSeconds + TTL_SECONDS }, key(), KIND)
}

/** What this browser asked for, or null: no cookie, one that was altered, or one that has ended. */
export function openSignInTicket(
  value: string | undefined,
  nowSeconds: number,
): SignInTicket | null {
  return openTicket(value, key(), nowSeconds, KIND)
}
