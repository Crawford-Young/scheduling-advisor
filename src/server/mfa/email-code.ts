import { createHmac, randomInt, randomUUID } from 'node:crypto'
import { and, eq, gt, sql } from 'drizzle-orm'
import { db } from '@/db'
import { emailCodes } from '@/db/schema'
import { env } from '@/env'
import { constantTimeEqual, ticketKey } from '@/server/signed-ticket'
import type { Accepting } from './statements'

// A six-digit code sent to the account's address (docs/agents/mfa.md). A plain
// server-only module. It is good once, for ten minutes and five tries, and only
// in the session that asked and for what it asked.

export type EmailCodePurpose = 'reset-start' | 'reset-finish' | 'set-up'

export const EMAIL_CODE_MINUTES = 10
const MINUTE_MS = 60_000
const TRIES = 5
const DIGITS = 6
const CODES = 10 ** DIGITS
const CODE = /^\d{6}$/
const KEY_LABEL = 'cybond email code v1'

export interface EmailCodeFor {
  readonly userId: string
  readonly sessionId: string
  readonly purpose: EmailCodePurpose
}

export interface IssuedCode {
  readonly id: string
  readonly code: string
}

/** Six digits can all be tried against a plain hash, so the hash has a key the database does not hold. */
function hashOf({ purpose, sessionId }: EmailCodeFor, code: string): string {
  return createHmac('sha256', ticketKey(env.AUTH_SECRET, KEY_LABEL))
    .update(`${purpose}:${sessionId}:${code}`)
    .digest('hex')
}

const matching = ({ userId, sessionId, purpose }: EmailCodeFor) =>
  and(
    eq(emailCodes.userId, userId),
    eq(emailCodes.sessionId, sessionId),
    eq(emailCodes.purpose, purpose),
  )

/** A new code in place of the one before it. Whoever asks sends it, or takes it back. */
export async function issueEmailCode(asked: EmailCodeFor): Promise<IssuedCode> {
  const code = String(randomInt(CODES)).padStart(DIGITS, '0')
  const row = {
    id: randomUUID(),
    codeHash: hashOf(asked, code),
    triesLeft: TRIES,
    expiresAt: new Date(Date.now() + EMAIL_CODE_MINUTES * MINUTE_MS),
  }
  await db
    .insert(emailCodes)
    .values({ ...asked, ...row })
    .onConflictDoUpdate({ target: [emailCodes.sessionId, emailCodes.purpose], set: row })
  return { id: row.id, code }
}

/** For a code whose email was not taken over: nobody will ever read it. */
export async function withdrawEmailCode(id: string): Promise<void> {
  await db.delete(emailCodes).where(eq(emailCodes.id, id))
}

/**
 * Uses up one try. A right code answers the write that spends it, for the
 * caller to run in the statement that acts on it: of two at once, one is
 * accepted. A wrong, old or used-up one answers null.
 */
export async function checkEmailCode(
  asked: EmailCodeFor,
  typed: string,
): Promise<Accepting | null> {
  const code = typed.replace(/\s/g, '')
  if (!CODE.test(code)) return null
  const [held] = await db
    .update(emailCodes)
    .set({ triesLeft: sql`${emailCodes.triesLeft} - 1` })
    .where(and(matching(asked), gt(emailCodes.triesLeft, 0), gt(emailCodes.expiresAt, sql`now()`)))
    .returning({ id: emailCodes.id, codeHash: emailCodes.codeHash })
  if (held === undefined) return null
  if (!constantTimeEqual(Buffer.from(held.codeHash), Buffer.from(hashOf(asked, code)))) return null
  const spending = db
    .delete(emailCodes)
    .where(eq(emailCodes.id, held.id))
    .returning({ userId: emailCodes.userId })
  // As SQL: an async function that returned the query itself would run it.
  return sql`${spending}`
}
