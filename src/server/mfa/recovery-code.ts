import { createHash, randomBytes } from 'node:crypto'
import { toBase32 } from './base32'

// The recovery codes themselves; src/server/mfa/statements.ts keeps their hashes.

export const RECOVERY_CODE_COUNT = 10
/** 80 random bits: too many to guess even from the stored hashes, so they need no slow hash. */
const CODE_BYTES = 10
const GROUPS = /.{4}(?=.)/g
const CODE = /^[A-Z2-7]{16}$/

/** Ten new codes, each `XXXX-XXXX-XXXX-XXXX`. */
export function newRecoveryCodes(): string[] {
  return Array.from({ length: RECOVERY_CODE_COUNT }, () =>
    toBase32(randomBytes(CODE_BYTES)).replace(GROUPS, '$&-'),
  )
}

/** The only form a code is stored or looked up in, or null for a text that cannot be a code. */
export function hashRecoveryCode(userId: string, typed: string): string | null {
  const code = typed.replace(/[\s-]/g, '').toUpperCase()
  if (!CODE.test(code)) return null
  return createHash('sha256').update(`recovery-code:${userId}:${code}`).digest('hex')
}
