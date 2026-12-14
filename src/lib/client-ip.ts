import { z } from 'zod'

const UNKNOWN_CLIENT = 'unknown'

/** Firebase App Hosting: Google's front end appends its own hop after the client's. */
export const DEFAULT_TRUSTED_PROXY_HOPS = 1
export const MAX_TRUSTED_PROXY_HOPS = 5

const HOPS_PATTERN = new RegExp(`^[0-${MAX_TRUSTED_PROXY_HOPS}]$`)

/**
 * `TRUSTED_PROXY_HOPS`: how many `x-forwarded-for` entries, counted from the
 * right, our own proxies appended after the client's address. One schema for
 * the boot check in src/env.ts and the read here, so a value that boots is the
 * value used.
 */
export const trustedProxyHopsSchema = z
  .string()
  .regex(
    HOPS_PATTERN,
    `TRUSTED_PROXY_HOPS must be a whole number from 0 to ${MAX_TRUSTED_PROXY_HOPS}`,
  )
  .default(String(DEFAULT_TRUSTED_PROXY_HOPS))
  .transform(Number)

function trustedProxyHops(): number {
  const parsed = trustedProxyHopsSchema.safeParse(process.env.TRUSTED_PROXY_HOPS)
  return parsed.success ? parsed.data : DEFAULT_TRUSTED_PROXY_HOPS
}

/**
 * The caller's address, for a per-IP rate-limit key. Every proxy appends the
 * address it received the request from, so the trusted entries are on the
 * RIGHT and anything left of them is client-chosen. Behind Google's front end
 * (Firebase App Hosting, Cloud Run) the header reads `<client-sent…>,
 * <client>, <google-front-end>`: skip `TRUSTED_PROXY_HOPS` entries (default 1)
 * from the right and take the next one. A header too short to hold that entry
 * answers the shared `unknown` bucket rather than the leftmost (spoofable)
 * entry, as does no header at all. No host-specific header is trusted. Confirm
 * the layout at cutover: the Cloud Run request log's `remoteIp` must match the
 * limiter key.
 */
export function clientIp(req: Request): string {
  const entries = req.headers.get('x-forwarded-for')?.split(',') ?? []
  const chosen = entries.at(-1 - trustedProxyHops())?.trim()
  return chosen || UNKNOWN_CLIENT
}
