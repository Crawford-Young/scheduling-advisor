import { and, eq, not, sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import type { BatchItem } from 'drizzle-orm/batch'
import type { PgColumn } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { authSessions, recoveryCodes, users } from '@/db/schema'
import { hashRecoveryCode, newRecoveryCodes } from './recovery-code'
import { hasSecondStepSql } from './state'

// The writes every second step shares (docs/agents/mfa.md). A plain
// server-only module. neon-http has no interactive transaction, so each rule
// that must hold together is one statement or one batch: a code is never spent
// without the session it opens, and a session never opened without the code.

/** A column as the target of an insert or a `set`, where a qualified name is a syntax error. */
export const bare = (column: PgColumn): SQL => sql`${sql.identifier(column.name)}`

/** A write that returns `user_id` for the one row it accepted, or nothing. */
export type Accepting = SQLWrapper

/**
 * SQL: this session still stands, and passed its second step or its owner has
 * none to pass. Where a reset took it away, the session has to have proved that
 * it reads the account's email too: the sign-in alone is not enough to say whose
 * new second step this is.
 */
const mayAddSql = (userId: string, sessionId: string): SQL => sql`exists (
  select 1 from ${authSessions}
  where ${authSessions.id} = ${sessionId} and ${authSessions.userId} = ${userId}
    and (${authSessions.mfaPassedAt} is not null or (
      not (${hasSecondStepSql(userId)}) and (${authSessions.emailPassedAt} is not null
        or not exists (select 1 from ${users} where ${users.id} = ${userId} and ${users.mustSetUpMfa})))))`

/** Marks this session's second step as passed, only if `accepting` accepted something of its owner's. */
export const passSession = (accepting: Accepting, sessionId: string): Promise<boolean> =>
  markSession(authSessions.mfaPassedAt, accepting, sessionId)

/** The same for the account's email, asked after a reset. It opens nothing but the set-up page. */
export const passEmail = (accepting: Accepting, sessionId: string): Promise<boolean> =>
  markSession(authSessions.emailPassedAt, accepting, sessionId)

async function markSession(
  mark: PgColumn,
  accepting: Accepting,
  sessionId: string,
): Promise<boolean> {
  const { rowCount } = await db.execute(sql`
    with accepted as ${accepting}
    update ${authSessions} set ${bare(mark)} = now() from accepted
    where ${authSessions.id} = ${sessionId} and ${authSessions.userId} = accepted.user_id`)
  return rowCount === 1
}

/** Makes changes to one person's second steps wait for each other. First in every batch below. */
export function lockPerson(userId: string) {
  return db.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update')
}

export interface Added {
  /** Ten new recovery codes, shown this once; null when unused ones were left. */
  readonly recoveryCodes: readonly string[] | null
}

/**
 * Adds a way to pass the second step, or answers null when `accepting` took
 * nothing. It is given a condition its write must carry: another device may
 * have added the first way since this session was read. The session it was added
 * from counts as passed; every other session has it to pass from now on.
 * Someone left with no recovery code gets ten, and someone who had to set this
 * up after a reset has.
 */
export async function addSecondStep(
  userId: string,
  sessionId: string,
  accepting: (mayAdd: SQL) => Accepting,
): Promise<Added | null> {
  const codes = newRecoveryCodes()
  const [, { rows }] = await db.batch([
    lockPerson(userId),
    db.execute<{ added: number; made: number }>(sql`
      with accepted as ${accepting(mayAddSql(userId, sessionId))},
      passed as (
        update ${authSessions} set ${bare(authSessions.mfaPassedAt)} = now() from accepted
        where ${authSessions.id} = ${sessionId} and ${authSessions.userId} = accepted.user_id
      ),
      set_up as (
        update ${users} set ${bare(users.mustSetUpMfa)} = false from accepted
        where ${users.id} = accepted.user_id
      ),
      made as (
        insert into ${recoveryCodes} (${bare(recoveryCodes.codeHash)}, ${bare(recoveryCodes.userId)})
        select code_hash, accepted.user_id from accepted, unnest(${hashes(userId, codes)}) as code_hash
        where not exists (select 1 from ${recoveryCodes} where ${recoveryCodes.userId} = ${userId})
        returning 1
      )
      select (select count(*)::int from accepted) as added, (select count(*)::int from made) as made`),
  ])
  const { added, made } = rows[0]!
  if (added === 0) return null
  return { recoveryCodes: made === 0 ? null : codes }
}

/**
 * Takes a way to pass the second step away. With the last one go the recovery
 * codes and every session's mark, so nothing counts as passed when a new one
 * is added later.
 */
export async function dropSecondStep(
  userId: string,
  removal: BatchItem<'pg'> & Promise<readonly unknown[]>,
): Promise<boolean> {
  const none = not(hasSecondStepSql(userId))
  const [, removed] = await db.batch([
    lockPerson(userId),
    removal,
    db.delete(recoveryCodes).where(and(eq(recoveryCodes.userId, userId), none)),
    db
      .update(authSessions)
      .set({ mfaPassedAt: null })
      .where(and(eq(authSessions.userId, userId), none)),
  ])
  return removed.length > 0
}

/** Ten new recovery codes in place of every earlier one, or null for someone with no second step. */
export async function replaceRecoveryCodes(userId: string): Promise<readonly string[] | null> {
  const codes = newRecoveryCodes()
  const [, , { rowCount }] = await db.batch([
    lockPerson(userId),
    db.delete(recoveryCodes).where(eq(recoveryCodes.userId, userId)),
    db.execute(sql`
      insert into ${recoveryCodes} (${bare(recoveryCodes.codeHash)}, ${bare(recoveryCodes.userId)})
      select code_hash, ${userId} from unnest(${hashes(userId, codes)}) as code_hash
      where ${hasSecondStepSql(userId)}`),
  ])
  return rowCount === codes.length ? codes : null
}

/**
 * Records that the codes `shown` is one of were written down. False when they
 * were replaced meanwhile, so what the person kept opens nothing.
 */
export async function markRecoveryCodesSaved(userId: string, shown: string): Promise<boolean> {
  const codeHash = hashRecoveryCode(userId, shown)
  if (codeHash === null) return false
  const { rowCount } = await db.execute(sql`
    update ${recoveryCodes} set ${bare(recoveryCodes.savedAt)} = now()
    where ${recoveryCodes.userId} = ${userId} and exists (
      select 1 from ${recoveryCodes} as held
      where held.user_id = ${userId} and held.code_hash = ${codeHash})`)
  return rowCount !== 0
}

/** Spends a recovery code to pass this session's second step. */
export async function spendRecoveryCode(
  userId: string,
  sessionId: string,
  typed: string,
): Promise<boolean> {
  const codeHash = hashRecoveryCode(userId, typed)
  if (codeHash === null) return false
  const spent = db
    .delete(recoveryCodes)
    .where(and(eq(recoveryCodes.codeHash, codeHash), eq(recoveryCodes.userId, userId)))
    .returning({ userId: recoveryCodes.userId })
  return passSession(spent, sessionId)
}

function hashes(userId: string, codes: readonly string[]): SQL {
  const list = codes.map((code) => sql`${hashRecoveryCode(userId, code)}`)
  return sql`array[${sql.join(list, sql`, `)}]::text[]`
}
