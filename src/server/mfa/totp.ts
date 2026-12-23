import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fromBase32, toBase32 } from './base32'

// The codes an authenticator app shows (RFC 6238, with the settings every app
// assumes: SHA-1, six digits, 30 seconds). Pure; src/server/mfa/authenticator.ts
// keeps the secrets and makes sure no code is taken twice.

export const STEP_MS = 30_000
const SECRET_BYTES = 20
const DIGITS = 6
const CODE = /^[0-9]{6}$/
const ISSUER = 'Cybond'
/** A clock may be one step off either way; the step now is tried first. */
const STEPS_AROUND_NOW = [0, -1, 1] as const
const COUNTER_BYTES = 8
const OFFSET_MASK = 0xf
const SIGN_MASK = 0x7fffffff

export function newSecret(): string {
  return toBase32(randomBytes(SECRET_BYTES))
}

/** The code of one 30-second step (RFC 4226 §5.3). */
export function codeAt(secret: string, step: number): string {
  const counter = Buffer.alloc(COUNTER_BYTES)
  counter.writeBigUInt64BE(BigInt(step))
  const digest = createHmac('sha1', fromBase32(secret)).update(counter).digest()
  const offset = digest.readUInt8(digest.length - 1) & OFFSET_MASK
  const number = digest.readUInt32BE(offset) & SIGN_MASK
  return String(number % 10 ** DIGITS).padStart(DIGITS, '0')
}

/** The step whose code was typed, or null. */
export function matchingStep(secret: string, typed: string, now: Date): number | null {
  const code = typed.replace(/\s/g, '')
  if (!CODE.test(code)) return null
  const current = Math.floor(now.getTime() / STEP_MS)
  const around = STEPS_AROUND_NOW.map((offset) => current + offset)
  return (
    around.find((step) => timingSafeEqual(Buffer.from(codeAt(secret, step)), Buffer.from(code))) ??
    null
  )
}

/** The address an authenticator app adds the account from; also what its QR code holds. */
export function authenticatorLink(secret: string, email: string): string {
  const query = new URLSearchParams({ secret, issuer: ISSUER }).toString()
  return `otpauth://totp/${ISSUER}:${encodeURIComponent(email)}?${query}`
}
