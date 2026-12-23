import { and, desc, eq, gt, sql } from 'drizzle-orm'
import { db } from '@/db'
import { authSessions } from '@/db/schema'

// Where someone is signed in (docs/agents/mfa.md). A plain server-only module.

export interface SignedInDevice {
  readonly id: string
  /** "Chrome on Windows", or null for a browser with no known name. */
  readonly label: string | null
  readonly signedInAt: Date
  /** Null while this session has passed no second step. */
  readonly passedAt: Date | null
}

/** Newest first. The session's token stays here: it opens the account. */
export function signedInDevices(userId: string): Promise<SignedInDevice[]> {
  return db
    .select({
      id: authSessions.id,
      label: authSessions.deviceLabel,
      signedInAt: authSessions.createdAt,
      passedAt: authSessions.mfaPassedAt,
    })
    .from(authSessions)
    .where(and(eq(authSessions.userId, userId), gt(authSessions.expiresAt, sql`now()`)))
    .orderBy(desc(authSessions.createdAt), authSessions.id)
}

export async function signOutDevice(userId: string, sessionId: string): Promise<boolean> {
  const ended = await db
    .delete(authSessions)
    .where(and(eq(authSessions.id, sessionId), eq(authSessions.userId, userId)))
    .returning({ id: authSessions.id })
  return ended.length > 0
}

export async function signOutEverywhere(userId: string): Promise<void> {
  await db.delete(authSessions).where(eq(authSessions.userId, userId))
}
