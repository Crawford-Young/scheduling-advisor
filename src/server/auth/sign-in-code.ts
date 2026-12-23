import 'server-only'
import { randomUUID } from 'node:crypto'
import { and, eq, lte, sql } from 'drizzle-orm'
import { db } from '@/db'
import { signInCodes } from '@/db/schema'
import {
  codeHash,
  newCodeLife,
  newDigits,
  oneTryLess,
  sameHash,
  typedDigits,
  usable,
} from '@/server/emailed-code'

// A six-digit code that signs someone in (docs/agents/auth-and-google.md). A
// plain server-only module. The table holds no address: the browser that asked
// carries it in a signed cookie (sign-in-code-cookie.ts), and the hash covers it.

const KEY_LABEL = 'cybond sign-in code v1'

/** What the browser's cookie says it asked for. */
export interface SignInCodeFor {
  readonly id: string
  /** In lower case, as `signInAddress` leaves it. */
  readonly email: string
}

export interface IssuedSignInCode {
  readonly id: string
  readonly code: string
}

const hashOf = ({ id, email }: SignInCodeFor, code: string): string =>
  codeHash(KEY_LABEL, `${id}:${email}`, code)

/** A new code. Whoever asks sends it, or takes it back. Clears away the ones that have expired. */
export async function issueSignInCode(email: string): Promise<IssuedSignInCode> {
  const id = randomUUID()
  const code = newDigits()
  await db.batch([
    db.delete(signInCodes).where(lte(signInCodes.expiresAt, sql`now()`)),
    db.insert(signInCodes).values({ id, codeHash: hashOf({ id, email }, code), ...newCodeLife() }),
  ])
  return { id, code }
}

/** For a code whose email was not taken over: nobody will ever read it. */
export async function withdrawSignInCode(id: string): Promise<void> {
  await db.delete(signInCodes).where(eq(signInCodes.id, id))
}

/**
 * Uses up one try, and the code itself when it is right: of two at once, one is
 * accepted. A wrong, old or used-up one is refused, all the same way.
 */
export async function spendSignInCode(asked: SignInCodeFor, typed: string): Promise<boolean> {
  const code = typedDigits(typed)
  if (code === null) return false
  const [held] = await db
    .update(signInCodes)
    .set({ triesLeft: oneTryLess(signInCodes) })
    .where(and(eq(signInCodes.id, asked.id), usable(signInCodes)))
    .returning({ codeHash: signInCodes.codeHash })
  if (held === undefined || !sameHash(held.codeHash, hashOf(asked, code))) return false
  const spent = await db
    .delete(signInCodes)
    .where(eq(signInCodes.id, asked.id))
    .returning({ id: signInCodes.id })
  return spent.length > 0
}
