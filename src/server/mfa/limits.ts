import { createHmac } from 'node:crypto'
import { headers } from 'next/headers'
import { env } from '@/env'
import { clientIp } from '@/lib/client-ip'
import { checkRateLimit, type RateLimitOutcome } from '@/lib/rate-limit-guard'
import {
  emailAccountRatelimit,
  emailCodeRatelimit,
  emailIpRatelimit,
  mfaAccountRatelimit,
  mfaIpRatelimit,
  mfaRecoveryRatelimit,
  passkeyRatelimit,
  signInEmailDayRatelimit,
} from '@/lib/redis'
import { ticketKey } from '@/server/signed-ticket'

// The rate limits of the second step (docs/agents/mfa.md) and of signing in with
// an emailed code (docs/agents/auth-and-google.md). A plain server-only
// module, so each key and what an outage does is in one place.

export type TypedCode = 'authenticator' | 'recovery' | 'email' | 'sign-in'

/** Whose tries they are: a user's (`u`), a session's (`s`) or those of one code (`c`). */
const TRIES_OF = {
  authenticator: { owner: 'u', limiter: mfaAccountRatelimit },
  recovery: { owner: 'u', limiter: mfaRecoveryRatelimit },
  email: { owner: 's', limiter: emailCodeRatelimit },
  'sign-in': { owner: 'c', limiter: emailCodeRatelimit },
} as const

const ADDRESS_KEY_LABEL = 'cybond sign-in address limit v1'
/** One count for everyone. */
const DAY_KEY = 'sign-in-emails'

const callerIp = async (): Promise<string> => clientIp({ headers: await headers() })

/**
 * One try at a typed code: from this IP, then for whoever types it. Fails CLOSED:
 * six digits can be guessed, so without a limiter none is checked. Wrong
 * authenticator codes can use up the account's few tries, but recovery codes
 * have their own, far larger allowance: one address cannot use that up, so the
 * owner always has a way in. An emailed code belongs to one session, so its
 * tries count for that session (`whose`): another one cannot use them up. One to
 * sign in with has no session yet, so there `whose` is the code's own id.
 */
export async function codeLimit(kind: TypedCode, whose: string): Promise<RateLimitOutcome> {
  const byIp = await checkRateLimit(`mfa:ip:${await callerIp()}`, {
    failClosed: true,
    limiter: mfaIpRatelimit,
  })
  if (byIp !== 'ok') return byIp
  const { owner, limiter } = TRIES_OF[kind]
  return checkRateLimit(`mfa:${kind}:${owner}:${whose}`, { failClosed: true, limiter })
}

const emailIpLimit = async (): Promise<RateLimitOutcome> =>
  checkRateLimit(`email:ip:${await callerIp()}`, { failClosed: true, limiter: emailIpRatelimit })

/**
 * One more code by email: from this IP, then for this account. Fails CLOSED:
 * the provider takes only so many a day, and a flood of them is somebody's inbox.
 */
export async function emailLimit(userId: string): Promise<RateLimitOutcome> {
  const byIp = await emailIpLimit()
  if (byIp !== 'ok') return byIp
  return checkRateLimit(`email:u:${userId}`, { failClosed: true, limiter: emailAccountRatelimit })
}

/** Tells addresses apart without naming one: the limiter's store never sees an address. */
const addressKey = (email: string): string =>
  createHmac('sha256', ticketKey(env.AUTH_SECRET, ADDRESS_KEY_LABEL))
    .update(email.toLowerCase())
    .digest('hex')

/**
 * One more code to sign in with: from this IP, then to this address, then
 * against the day's total, which comes last so that a refused request takes
 * nothing from it. Fails CLOSED, as `emailLimit` does.
 */
export async function signInEmailLimit(email: string): Promise<RateLimitOutcome> {
  const byIp = await emailIpLimit()
  if (byIp !== 'ok') return byIp
  const byAddress = await checkRateLimit(`email:a:${addressKey(email)}`, {
    failClosed: true,
    limiter: emailAccountRatelimit,
  })
  if (byAddress !== 'ok') return byAddress
  return checkRateLimit(DAY_KEY, { failClosed: true, limiter: signInEmailDayRatelimit })
}

/** Cancelling a reset from its email. Fails open: the link's secret is not guessed. */
export async function cancelLinkLimit(): Promise<RateLimitOutcome> {
  return checkRateLimit(`cancel-link:ip:${await callerIp()}`, { limiter: passkeyRatelimit })
}

/** Asking for a passkey, or answering with one, from this IP. Fails open: a signature is not guessed. */
export async function passkeyLimit(): Promise<RateLimitOutcome> {
  return checkRateLimit(`passkey:ip:${await callerIp()}`, { limiter: passkeyRatelimit })
}
