import { headers } from 'next/headers'
import { clientIp } from '@/lib/client-ip'
import { checkRateLimit, type RateLimitOutcome } from '@/lib/rate-limit-guard'
import { mfaAccountRatelimit, mfaIpRatelimit, passkeyRatelimit } from '@/lib/redis'

// The second step's rate limits (docs/agents/mfa.md). A plain server-only
// module, so each key and what an outage does is in one place.

export type TypedCode = 'authenticator' | 'recovery'

const callerIp = async (): Promise<string> => clientIp({ headers: await headers() })

/**
 * One try at a typed code: from this IP, then for this account. Fails CLOSED:
 * six digits can be guessed, so without a limiter none is checked. The two
 * kinds count apart, so someone guessing at one never locks its owner out of
 * the other.
 */
export async function codeLimit(kind: TypedCode, userId: string): Promise<RateLimitOutcome> {
  const byIp = await checkRateLimit(`mfa:ip:${await callerIp()}`, {
    failClosed: true,
    limiter: mfaIpRatelimit,
  })
  if (byIp !== 'ok') return byIp
  return checkRateLimit(`mfa:${kind}:u:${userId}`, {
    failClosed: true,
    limiter: mfaAccountRatelimit,
  })
}

/** Asking for a passkey, or answering with one, from this IP. Fails open: a signature is not guessed. */
export async function passkeyLimit(): Promise<RateLimitOutcome> {
  return checkRateLimit(`passkey:ip:${await callerIp()}`, { limiter: passkeyRatelimit })
}
