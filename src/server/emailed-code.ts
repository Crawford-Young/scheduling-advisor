import { createHmac, randomInt } from 'node:crypto'
import { and, gt, sql, type Column, type SQL } from 'drizzle-orm'
import { env } from '@/env'
import { constantTimeEqual, ticketKey } from '@/server/signed-ticket'

// What every six-digit code sent by email has in common: how it is made, kept,
// and typed back. A plain server-only module. Whose code it is, and what it is
// good for, is in src/server/mfa/email-code.ts (the second step's reset) and
// src/server/auth/sign-in-code.ts (signing in).

export const EMAIL_CODE_MINUTES = 10
const MINUTE_MS = 60_000
const TRIES = 5
const DIGITS = 6
const CODES = 10 ** DIGITS
const CODE = /^\d{6}$/

/** What a new code starts with, beside its hash. */
export interface CodeLife {
  readonly triesLeft: number
  readonly expiresAt: Date
}

interface CodeColumns {
  readonly triesLeft: Column
  readonly expiresAt: Column
}

export const newDigits = (): string => String(randomInt(CODES)).padStart(DIGITS, '0')

export const newCodeLife = (): CodeLife => ({
  triesLeft: TRIES,
  expiresAt: new Date(Date.now() + EMAIL_CODE_MINUTES * MINUTE_MS),
})

/** The six digits somebody typed, or null when it cannot be a code. */
export function typedDigits(typed: string): string | null {
  const code = typed.replace(/\s/g, '')
  return CODE.test(code) ? code : null
}

/**
 * Six digits can all be tried against a plain hash, so the hash has a key the
 * database does not hold: one per use (`keyLabel`). `about` ties it to what the
 * code is good for.
 */
export function codeHash(keyLabel: string, about: string, code: string): string {
  return createHmac('sha256', ticketKey(env.AUTH_SECRET, keyLabel))
    .update(`${about}:${code}`)
    .digest('hex')
}

export const sameHash = (held: string, typed: string): boolean =>
  constantTimeEqual(Buffer.from(held), Buffer.from(typed))

/** SQL: it has tries left and has not expired. */
export const usable = ({ triesLeft, expiresAt }: CodeColumns): SQL | undefined =>
  and(gt(triesLeft, 0), gt(expiresAt, sql`now()`))

/** SQL: one try fewer. */
export const oneTryLess = ({ triesLeft }: CodeColumns): SQL => sql`${triesLeft} - 1`
