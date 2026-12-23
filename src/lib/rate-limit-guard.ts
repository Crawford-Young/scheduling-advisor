import { ratelimit } from '@/lib/redis'
import { reportError } from '@/lib/report-error'

// A plain module (never 'use server'): every rate-limited action and route
// calls this instead of `ratelimit.limit` directly, so an unreachable limiter
// (Upstash) is handled in ONE place.

/** Shared copy for a fail-closed site that refuses while the limiter is down. */
export const UNAVAILABLE_MESSAGE = 'Service unavailable, try again'

export type RateLimitOutcome = 'ok' | 'limited' | 'unavailable'

interface RateLimitOptions {
  /**
   * Refuse (`unavailable`) when the limiter throws. Only for work that costs
   * AI or money (the Cy chat and Stripe checkout/portal routes), MCP writes,
   * credential minting (the OAuth token endpoint, client registration and
   * the outbound client metadata fetch, `src/server/oauth/limits.ts`), and the
   * codes typed at the second step (`src/server/mfa/limits.ts`): without a
   * limiter it could run, or be guessed at, unbounded.
   * Everything else fails OPEN: the limiter is abuse protection, and its outage
   * must not stop a person saving their own data.
   */
  readonly failClosed?: boolean
  /**
   * A dedicated limiter with its own, stricter window (`@/lib/redis`), in place
   * of the shared one. Only for a site whose calls must stay few, such as
   * guessing a promotion code.
   */
  readonly limiter?: RateLimiter
}

/** The one method of `@upstash/ratelimit`'s `Ratelimit` this guard calls. */
export interface RateLimiter {
  limit(identifier: string): Promise<{ readonly success: boolean; readonly reason?: string }>
}

/**
 * `ok` (allowed, or the limiter threw and the site fails open), `limited`
 * (over the limit) or `unavailable` (the limiter threw and the site fails
 * closed). A throw, or a limiter that timed out (the library resolves that as allowed), is always reported. Never throws.
 */
export async function checkRateLimit(
  identifier: string,
  options: RateLimitOptions = {},
): Promise<RateLimitOutcome> {
  try {
    const result = await (options.limiter ?? ratelimit).limit(identifier)
    // @upstash/ratelimit races every call against a timeout and, when the
    // timeout wins, RESOLVES `{ success: true, reason: 'timeout' }` instead of
    // throwing: a hanging limiter is an outage too.
    if (result.reason === 'timeout') throw new Error('Rate limiter timed out')
    return result.success ? 'ok' : 'limited'
  } catch (error) {
    reportError(error)
    return options.failClosed === true ? 'unavailable' : 'ok'
  }
}

/** The read-only method of `@upstash/ratelimit`'s `Ratelimit` that `peekRateLimit` calls. */
export interface RemainingReader {
  getRemaining(identifier: string): Promise<{ readonly remaining: number }>
}

interface PeekOptions {
  /** As in `checkRateLimit`: refuse (`unavailable`) when the read fails. */
  readonly failClosed?: boolean
  readonly limiter: RemainingReader
}

/**
 * How long a budget read may take before it counts as an outage. The library
 * races `limit` against its own 5 s timeout, but not `getRemaining`.
 */
export const PEEK_TIMEOUT_MS = 5000

/**
 * Whether `identifier` still has budget, WITHOUT spending any: `limited` once
 * none remains. For a site that spends only on some outcomes (on `/api/mcp`,
 * the IP bucket spends only on a failed bearer check, the bearer bucket only
 * on a valid token its limits refuse).
 * Same outage rules as `checkRateLimit`, and a read that hangs is an outage
 * too. Never throws.
 */
export async function peekRateLimit(
  identifier: string,
  options: PeekOptions,
): Promise<RateLimitOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('Rate limiter timed out')), PEEK_TIMEOUT_MS)
  })
  try {
    const { remaining } = await Promise.race([options.limiter.getRemaining(identifier), timeout])
    return remaining > 0 ? 'ok' : 'limited'
  } catch (error) {
    reportError(error)
    return options.failClosed === true ? 'unavailable' : 'ok'
  } finally {
    clearTimeout(timer)
  }
}
