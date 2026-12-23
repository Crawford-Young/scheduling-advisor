import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { emailCodes } from '@/db/schema'
import {
  codeHash,
  newCodeLife,
  newDigits,
  oneTryLess,
  sameHash,
  typedDigits,
  usable,
} from '@/server/emailed-code'
import type { Accepting } from './statements'

// A six-digit code sent to the account's address (docs/agents/mfa.md). A plain
// server-only module. It is good once, for ten minutes and five tries, and only
// in the session that asked and for what it asked.

export type EmailCodePurpose = 'reset-start' | 'reset-finish' | 'set-up'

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

const hashOf = ({ purpose, sessionId }: EmailCodeFor, code: string): string =>
  codeHash(KEY_LABEL, `${purpose}:${sessionId}`, code)

const matching = ({ userId, sessionId, purpose }: EmailCodeFor) =>
  and(
    eq(emailCodes.userId, userId),
    eq(emailCodes.sessionId, sessionId),
    eq(emailCodes.purpose, purpose),
  )

/** A new code in place of the one before it. Whoever asks sends it, or takes it back. */
export async function issueEmailCode(asked: EmailCodeFor): Promise<IssuedCode> {
  const code = newDigits()
  const row = { id: randomUUID(), codeHash: hashOf(asked, code), ...newCodeLife() }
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
  const code = typedDigits(typed)
  if (code === null) return null
  const [held] = await db
    .update(emailCodes)
    .set({ triesLeft: oneTryLess(emailCodes) })
    .where(and(matching(asked), usable(emailCodes)))
    .returning({ id: emailCodes.id, codeHash: emailCodes.codeHash })
  if (held === undefined || !sameHash(held.codeHash, hashOf(asked, code))) return null
  const spending = db
    .delete(emailCodes)
    .where(eq(emailCodes.id, held.id))
    .returning({ userId: emailCodes.userId })
  // As SQL: an async function that returned the query itself would run it.
  return sql`${spending}`
}
