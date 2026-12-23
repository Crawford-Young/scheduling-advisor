import { headers } from 'next/headers'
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
} from '@/lib/redis'

// The second step's rate limits (docs/agents/mfa.md). A plain server-only
// module, so each key and what an outage does is in one place.

export type TypedCode = 'authenticator' | 'recovery' | 'email'

const ACCOUNT_LIMITER = {
  authenticator: mfaAccountRatelimit,
  recovery: mfaRecoveryRatelimit,
  email: emailCodeRatelimit,
}

const callerIp = async (): Promise<string> => clientIp({ headers: await headers() })

/**
 * One try at a typed code: from this IP, then for whoever types it. Fails CLOSED:
 * six digits can be guessed, so without a limiter none is checked. Wrong
 * authenticator codes can use up the account's few tries, but recovery codes
 * have their own, far larger allowance: one address cannot use that up, so the
 * owner always has a way in. An emailed code belongs to one session, so its
 * tries count for that session (`whose`): another one cannot use them up.
 */
export async function codeLimit(kind: TypedCode, whose: string): Promise<RateLimitOutcome> {
  const byIp = await checkRateLimit(`mfa:ip:${await callerIp()}`, {
    failClosed: true,
    limiter: mfaIpRatelimit,
  })
  if (byIp !== 'ok') return byIp
  return checkRateLimit(`mfa:${kind}:${kind === 'email' ? 's' : 'u'}:${whose}`, {
    failClosed: true,
    limiter: ACCOUNT_LIMITER[kind],
  })
}

/**
 * One more code by email: from this IP, then for this account. Fails CLOSED:
 * the provider takes only so many a day, and a flood of them is somebody's inbox.
 */
export async function emailLimit(userId: string): Promise<RateLimitOutcome> {
  const byIp = await checkRateLimit(`email:ip:${await callerIp()}`, {
    failClosed: true,
    limiter: emailIpRatelimit,
  })
  if (byIp !== 'ok') return byIp
  return checkRateLimit(`email:u:${userId}`, { failClosed: true, limiter: emailAccountRatelimit })
}

/** Cancelling a reset from its email. Fails open: the link's secret is not guessed. */
export async function cancelLinkLimit(): Promise<RateLimitOutcome> {
  return checkRateLimit(`cancel-link:ip:${await callerIp()}`, { limiter: passkeyRatelimit })
}

/** Asking for a passkey, or answering with one, from this IP. Fails open: a signature is not guessed. */
export async function passkeyLimit(): Promise<RateLimitOutcome> {
  return checkRateLimit(`passkey:ip:${await callerIp()}`, { limiter: passkeyRatelimit })
}
