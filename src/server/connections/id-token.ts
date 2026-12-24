import type { z } from 'zod'

// An ID token's claims, for a connect (cybond-specs#62, #63). A PLAIN
// server-only module. Only for a token that came straight from the provider's
// token endpoint over TLS: its signature then adds nothing (OpenID Connect Core
// 3.1.3.7), so it is NOT checked here. The caller checks who it is for, who
// issued it, its nonce and its expiry.

const JWT_PARTS = 3

/** The claims, or null when the token is absent, malformed or lacks one the schema needs. */
export function claimsOf<T>(idToken: string | undefined, schema: z.ZodType<T>): T | null {
  const parts = (idToken ?? '').split('.')
  if (parts.length !== JWT_PARTS) return null
  try {
    return schema.parse(JSON.parse(Buffer.from(parts[1]!, 'base64url').toString()))
  } catch {
    return null
  }
}
