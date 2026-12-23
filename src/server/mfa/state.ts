import { and, count, eq, isNotNull, or, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { authenticatorApps, passkeys, recoveryCodes, users } from '@/db/schema'
import type { OpenSession } from '@/server/auth/session'

// Whether someone has a second step, and whether a session passed it
// (docs/agents/mfa.md). A plain server-only module: it takes a user id, so it
// is never `'use server'`. There is no "MFA is on" flag to fall out of step:
// it is on while there is something to pass it with.

const MINUTE_MS = 60_000
/** How long a passed second step counts for a change to the account itself. */
export const FRESH_MS = 15 * MINUTE_MS

/** SQL: this person has a passkey or an authenticator app in use. */
export function hasSecondStepSql(userId: string): SQL<boolean> {
  const passkey = db
    .select({ one: sql`1` })
    .from(passkeys)
    .where(eq(passkeys.userId, userId))
  const app = db
    .select({ one: sql`1` })
    .from(authenticatorApps)
    .where(and(eq(authenticatorApps.userId, userId), isNotNull(authenticatorApps.secret)))
  return sql<boolean>`${or(sql`exists ${passkey}`, sql`exists ${app}`)}`
}

export async function hasSecondStep(userId: string): Promise<boolean> {
  const { rows } = await db.execute<{ on: boolean }>(
    sql`select ${hasSecondStepSql(userId)} as "on"`,
  )
  return rows[0]!.on
}

/**
 * What a session still owes before it opens anything: a second step to pass,
 * or one to set up again after a reset took the last one away.
 */
export type StepOwed = 'nothing' | 'pass' | 'set-up'

export async function stepOwed({ user, mfaPassedAt }: OpenSession): Promise<StepOwed> {
  if (mfaPassedAt !== null) return 'nothing'
  const { rows } = await db.execute<{ on: boolean; must: boolean }>(
    sql`select ${hasSecondStepSql(user.id)} as "on", ${users.mustSetUpMfa} as "must"
      from ${users} where ${users.id} = ${user.id}`,
  )
  // Someone deleted meanwhile has no row, and a session that opens nothing.
  const { on, must } = rows[0] ?? { on: true, must: false }
  if (on) return 'pass'
  return must ? 'set-up' : 'nothing'
}

export function isFresh(at: Date | null, now: Date = new Date()): boolean {
  return at !== null && now.getTime() - at.getTime() < FRESH_MS
}

export interface RecoveryCodesHeld {
  readonly left: number
  /** Their owner said they were written down. False means they may exist nowhere but here. */
  readonly saved: boolean
}

export async function recoveryCodesHeld(userId: string): Promise<RecoveryCodesHeld> {
  const [row] = await db
    .select({ left: count(), saved: count(recoveryCodes.savedAt) })
    .from(recoveryCodes)
    .where(eq(recoveryCodes.userId, userId))
  const { left, saved } = row!
  return { left, saved: saved === left }
}
