import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'

// The secrets the authorization server mints (docs/agents/mcp-oauth.md). A
// plain server-only module: Node built-ins only, no db, no session. Every
// secret is 32 random bytes; only its SHA-256 hex is ever stored, so a
// database dump holds nothing a client could present.

export const ACCESS_TOKEN_PREFIX = 'cyb_at_'
export const REFRESH_TOKEN_PREFIX = 'cyb_rt_'
/** A DCR client's id. A CIMD client's id is its https URL, so the two never collide. */
export const DCR_CLIENT_ID_PREFIX = 'dcr_'

const SECRET_BYTES = 32
/** A client id is an identifier, not a secret: 128 bits only keeps it unguessable to enumerate. */
const DCR_CLIENT_ID_BYTES = 16
/** RFC 7636 §4.1: 43 to 128 characters of the unreserved alphabet. */
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/
/** BASE64URL(SHA-256(verifier)) with no padding is always 43 characters. */
const CODE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/

/** 32 random bytes, base64url, no padding. */
export function randomToken(): string {
  return randomBytes(SECRET_BYTES).toString('base64url')
}

/** An authorization code: 32 random bytes, no prefix (it travels in a redirect URL). */
export function mintCode(): string {
  return randomToken()
}

export function mintDcrClientId(): string {
  return `${DCR_CLIENT_ID_PREFIX}${randomBytes(DCR_CLIENT_ID_BYTES).toString('base64url')}`
}

export function mintAccessToken(): string {
  return `${ACCESS_TOKEN_PREFIX}${randomToken()}`
}

export function mintRefreshToken(): string {
  return `${REFRESH_TOKEN_PREFIX}${randomToken()}`
}

/** The only form a secret is stored or looked up in. 256-bit random input needs no salt. */
export function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

export function isCodeVerifier(value: string): boolean {
  return CODE_VERIFIER.test(value)
}

export function isCodeChallenge(value: string): boolean {
  return CODE_CHALLENGE.test(value)
}

/** S256: BASE64URL(SHA-256(ASCII(verifier))). `plain` is never supported. */
export function pkceChallengeOf(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url')
}

/** The verifier's S256 challenge equals the stored one, compared in constant time. */
export function pkceMatches(verifier: string, challenge: string): boolean {
  if (!isCodeVerifier(verifier) || !isCodeChallenge(challenge)) return false
  return timingSafeEqual(Buffer.from(pkceChallengeOf(verifier)), Buffer.from(challenge))
}
