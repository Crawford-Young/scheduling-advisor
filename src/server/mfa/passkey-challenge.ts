import { and, eq, gt, isNull, lt, sql } from 'drizzle-orm'
import { cookies } from 'next/headers'
import { z } from 'zod'
import { db } from '@/db'
import { passkeyChallenges } from '@/db/schema'

// What a passkey is asked to sign (docs/agents/mfa.md). A plain server-only
// module. The challenge stays in the database and the browser keeps only its
// row id, so an answer is good once: a signed cookie could be answered twice.

export type ChallengePurpose = (typeof passkeyChallenges.$inferSelect)['purpose']

export const PASSKEY_COOKIE = '__Host-cy_passkey'
const TTL_SECONDS = 300
const COOKIE_OPTIONS = Object.freeze({
  path: '/',
  httpOnly: true,
  secure: true,
  sameSite: 'strict',
  maxAge: TTL_SECONDS,
} as const)

/** Keeps `challenge` for one answer from this browser. `userId` is null while nobody is known. */
export async function keepChallenge(
  challenge: string,
  purpose: ChallengePurpose,
  userId: string | null,
): Promise<void> {
  const [, [row]] = await db.batch([
    db.delete(passkeyChallenges).where(lt(passkeyChallenges.expiresAt, sql`now()`)),
    db
      .insert(passkeyChallenges)
      .values({
        challenge,
        purpose,
        userId,
        expiresAt: sql`now() + make_interval(secs => ${TTL_SECONDS})`,
      })
      .returning({ id: passkeyChallenges.id }),
  ])
  const jar = await cookies()
  jar.set(PASSKEY_COOKIE, row!.id, COOKIE_OPTIONS)
}

/** The challenge this browser was given for this purpose and person, ended by being read. */
export async function takeChallenge(
  purpose: ChallengePurpose,
  userId: string | null,
): Promise<string | null> {
  const jar = await cookies()
  const id = z.uuid().safeParse(jar.get(PASSKEY_COOKIE)?.value)
  if (!id.success) return null
  jar.set(PASSKEY_COOKIE, '', { ...COOKIE_OPTIONS, maxAge: 0 })
  const [row] = await db
    .delete(passkeyChallenges)
    .where(
      and(
        eq(passkeyChallenges.id, id.data),
        eq(passkeyChallenges.purpose, purpose),
        userId === null ? isNull(passkeyChallenges.userId) : eq(passkeyChallenges.userId, userId),
        gt(passkeyChallenges.expiresAt, sql`now()`),
      ),
    )
    .returning({ challenge: passkeyChallenges.challenge })
  return row?.challenge ?? null
}
