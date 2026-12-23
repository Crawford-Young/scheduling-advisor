import { openSession } from '@/auth'
import { confirmPath, SET_UP_PATH } from '@/lib/login-callback'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import type { OpenSession } from '@/server/auth/session'
import { isFresh } from './state'

// Who may change the account itself (docs/agents/mfa.md). A plain server-only
// module, never `'use server'`: the session comes only from `openSession`.

export interface Refusal {
  readonly error: string
}

/** The person has to prove who they are again first, on the page at this address. */
export interface ConfirmFirst {
  readonly confirm: string
}

/** Someone with no second step proved who they are when they signed in. */
export const provenAt = (session: OpenSession): Date => session.mfaPassedAt ?? session.startedAt

/**
 * The session, if it may add or take away a way of signing in right now: one
 * that passed its second step in the last few minutes. `returnTo` is the page
 * the confirmation leads back to.
 */
export async function securityActor(
  returnTo: string,
): Promise<OpenSession | Refusal | ConfirmFirst> {
  const { session, pending } = await openSession()
  if (session === null || pending) return { error: 'Unauthorized' }
  if ((await checkRateLimit(session.user.id)) === 'limited') return { error: 'Too many requests' }
  return isFresh(provenAt(session)) ? session : { confirm: confirmPath(returnTo) }
}

/**
 * What a session that a reset left with nothing but the set-up page still has
 * to prove before it may add a second step: a recent sign-in, then the
 * account's email. Null when nothing is left.
 */
export function setUpOwes({ startedAt, emailPassedAt }: OpenSession): 'sign-in' | 'email' | null {
  if (!isFresh(emailPassedAt ?? startedAt)) return 'sign-in'
  return emailPassedAt === null ? 'email' : null
}

/**
 * The same, for adding a way of signing in: also open to a session that a reset
 * left with nothing but the set-up page, once it has nothing left to prove there.
 */
export async function settingUpActor(
  returnTo: string,
): Promise<OpenSession | Refusal | ConfirmFirst> {
  const { session, mustSetUp } = await openSession()
  if (session === null || !mustSetUp) return securityActor(returnTo)
  if ((await checkRateLimit(session.user.id)) === 'limited') return { error: 'Too many requests' }
  return setUpOwes(session) === null ? session : { confirm: SET_UP_PATH }
}

/**
 * Whether this person must pass their second step again before connecting a
 * calendar or an outside app. Never asked of someone who has none. This is a
 * second read, after the caller's own `auth()`: one that finds nobody, or could
 * not ask, proves nothing, so it asks for the confirmation too.
 */
export async function mustConfirm(): Promise<boolean> {
  const { session, pending } = await openSession()
  if (session === null || pending) return true
  return session.mfaPassedAt !== null && !isFresh(session.mfaPassedAt)
}
