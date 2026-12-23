import { createHash } from 'node:crypto'
import { and, eq, gt, isNotNull, isNull, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import {
  accounts,
  authSessions,
  authenticatorApps,
  mfaResets,
  oauthGrants,
  passkeys,
  pushSubscriptions,
  recoveryCodes,
  users,
} from '@/db/schema'
import type { OpenSession } from '@/server/auth/session'
import {
  forgetConnectionsSql,
  forgottenSql,
  lockSignIns,
  type ForgottenGrant,
} from '@/server/connections/forget'
import { FRESH_MS } from './state'
import { bare, lockPerson, type Accepting } from './statements'

// Taking a lost second step away (docs/agents/mfa.md): what a reset is, and
// each change to one. A plain server-only module: it takes user ids, so it is
// never `'use server'`. Nothing here runs on a timer; the times are read when
// someone comes back.

const HOUR_MS = 3_600_000
const HOURS_PER_DAY = 24
export const RESET_WAIT_HOURS = 72
export const RESET_FINISH_DAYS = 7
/** From its warning on, the longest a reset can be open. */
const RESET_LIFE_HOURS = RESET_WAIT_HOURS + RESET_FINISH_DAYS * HOURS_PER_DAY
/** After this many cancels from devices within one reset's life, the button on a device no longer does. */
const MAX_DEVICE_CANCELS = 3
/** Far longer than sending the warning takes: the request that opened it is gone. */
const UNSENT_MINUTES = 5
const MS_PER_SECOND = 1000

export interface Reset {
  readonly id: string
  /** From here on it can be finished. */
  readonly readyAt: Date
  /** From here on it is as if it had never started. */
  readonly lapsesAt: Date
  readonly deviceCancelAllowed: boolean
}

/**
 * Whether Google has to vouch for a person before a reset goes on. An emailed
 * code proves the mailbox, and so does the code a reset asks for: together they
 * would let the mailbox alone take a second step away. An account with no
 * Google sign-in has nothing more to ask for.
 */
export async function resetNeedsGoogle({
  user,
  byEmailCode,
}: Pick<OpenSession, 'user' | 'byEmailCode'>): Promise<boolean> {
  if (!byEmailCode) return false
  const [google] = await db
    .select({ userId: accounts.userId })
    .from(accounts)
    .where(and(eq(accounts.userId, user.id), eq(accounts.provider, 'google')))
    .limit(1)
  return google !== undefined
}

const hours = (n: number): SQL => sql`make_interval(hours => ${n}::int)`
const minutes = (n: number): SQL => sql`make_interval(mins => ${n}::int)`

/** SQL: started, not closed, and not lapsed. */
const openSql = (userId: string): SQL | undefined =>
  and(
    eq(mfaResets.userId, userId),
    isNull(mfaResets.closedAt),
    isNotNull(mfaResets.startedAt),
    gt(mfaResets.startedAt, sql`now() - ${hours(RESET_LIFE_HOURS)}`),
  )

const readySql = sql`${mfaResets.startedAt} <= now() - ${hours(RESET_WAIT_HOURS)}`

const hashCancelToken = (token: string): string => createHash('sha256').update(token).digest('hex')

const FIELDS = {
  id: mfaResets.id,
  startedAt: mfaResets.startedAt,
  deviceCancelAllowed: mfaResets.deviceCancelAllowed,
}

function resetOf(row: {
  readonly id: string
  readonly startedAt: Date | null
  readonly deviceCancelAllowed: boolean
}): Reset {
  const started = row.startedAt!
  return {
    id: row.id,
    readyAt: readyAfter(started),
    lapsesAt: new Date(started.getTime() + RESET_LIFE_HOURS * HOUR_MS),
    deviceCancelAllowed: row.deviceCancelAllowed,
  }
}

/** When a reset started at `start` can be finished. */
export const readyAfter = (start: Date): Date =>
  new Date(start.getTime() + RESET_WAIT_HOURS * HOUR_MS)

export const isReady = ({ readyAt }: Reset, now: Date = new Date()): boolean => readyAt <= now

export async function openResetOf(userId: string): Promise<Reset | null> {
  const [row] = await db.select(FIELDS).from(mfaResets).where(openSql(userId))
  return row === undefined ? null : resetOf(row)
}

/**
 * Spends the code and writes a reset down, not started: it starts once its
 * warning is on its way. Null when the code was spent meanwhile, or another
 * reset is open.
 */
export async function prepareReset(
  userId: string,
  spent: Accepting,
  cancelToken: string,
): Promise<string | null> {
  const mine = eq(mfaResets.userId, userId)
  const [, , , { rows }] = await db.batch([
    lockPerson(userId),
    db
      .update(mfaResets)
      .set({ closedAt: sql`now()`, outcome: 'lapsed' })
      .where(
        and(
          mine,
          isNull(mfaResets.closedAt),
          sql`${mfaResets.startedAt} <= now() - ${hours(RESET_LIFE_HOURS)}`,
        ),
      ),
    db
      .delete(mfaResets)
      .where(
        and(
          mine,
          isNull(mfaResets.closedAt),
          isNull(mfaResets.startedAt),
          sql`${mfaResets.createdAt} < now() - ${minutes(UNSENT_MINUTES)}`,
        ),
      ),
    db.execute<{ id: string }>(sql`
      with accepted as ${spent}
      insert into ${mfaResets} (${bare(mfaResets.userId)}, ${bare(mfaResets.cancelTokenHash)},
        ${bare(mfaResets.deviceCancelAllowed)})
      select accepted.user_id, ${hashCancelToken(cancelToken)}, (
        select count(*) < ${MAX_DEVICE_CANCELS}::int from ${mfaResets}
        where ${mine} and ${mfaResets.outcome} = 'device-cancelled'
          and ${mfaResets.closedAt} > now() - ${hours(RESET_LIFE_HOURS)})
      from accepted
      on conflict (${bare(mfaResets.userId)}) where ${bare(mfaResets.closedAt)} is null do nothing
      returning ${mfaResets.id}`),
  ])
  return rows[0]?.id ?? null
}

/** The warning is on its way: the wait runs from now. Null when its link already cancelled it. */
export async function startReset(id: string): Promise<Reset | null> {
  const [row] = await db
    .update(mfaResets)
    .set({ startedAt: sql`now()` })
    .where(and(eq(mfaResets.id, id), isNull(mfaResets.closedAt), isNull(mfaResets.startedAt)))
    .returning(FIELDS)
  return row === undefined ? null : resetOf(row)
}

/** Nobody could be warned, so there is no reset. */
export async function dropUnstartedReset(id: string): Promise<void> {
  await db.delete(mfaResets).where(and(eq(mfaResets.id, id), isNull(mfaResets.startedAt)))
}

/**
 * Cancels from a signed-in device, only if it passed its second step a moment
 * ago. The reset's id, or null when there was none to cancel from a device.
 */
export async function cancelFromDevice(userId: string, sessionId: string): Promise<string | null> {
  const passedHere = db
    .select({ one: sql`1` })
    .from(authSessions)
    .where(
      and(
        eq(authSessions.id, sessionId),
        eq(authSessions.userId, userId),
        sql`${authSessions.mfaPassedAt} > now() - make_interval(secs => ${FRESH_MS / MS_PER_SECOND}::int)`,
      ),
    )
  return cancelOpen(
    userId,
    'device-cancelled',
    and(eq(mfaResets.deviceCancelAllowed, true), sql`exists ${passedHere}`),
  )
}

/**
 * Signing in with the second step cancels too: whoever did has not lost it.
 * It counts for no lock-out, and none stops it.
 */
export async function cancelBySigningIn(userId: string): Promise<string | null> {
  return cancelOpen(userId, 'sign-in-cancelled')
}

async function cancelOpen(
  userId: string,
  outcome: 'device-cancelled' | 'sign-in-cancelled',
  only?: SQL,
): Promise<string | null> {
  const [cancelled] = await db
    .update(mfaResets)
    .set({ closedAt: sql`now()`, outcome })
    .where(and(openSql(userId), only))
    .returning({ id: mfaResets.id })
  return cancelled?.id ?? null
}

export interface CancelledReset {
  readonly id: string
  readonly userId: string
}

/** Cancels with the secret from the warning email, before it started too. */
export async function cancelWithToken(token: string): Promise<CancelledReset | null> {
  const [cancelled] = await db
    .update(mfaResets)
    .set({ closedAt: sql`now()`, outcome: 'email-cancelled' })
    .where(and(eq(mfaResets.cancelTokenHash, hashCancelToken(token)), isNull(mfaResets.closedAt)))
    .returning({ id: mfaResets.id, userId: mfaResets.userId })
  return cancelled ?? null
}

export interface FinishedReset {
  readonly id: string
  /** For the caller to revoke at Google. */
  readonly forgotten: readonly ForgottenGrant[]
}

/**
 * Finishes a reset whose wait is over: in one statement with the code it
 * spends, every second step goes, every device is signed out, and every
 * calendar and connected app is disconnected. All of it, or nothing.
 */
export async function finishReset(userId: string, spent: Accepting): Promise<FinishedReset | null> {
  const gate = sql`closed`
  const done = sql`exists (select 1 from ${gate})`
  const [, , { rows }] = await db.batch([
    lockPerson(userId),
    lockSignIns(userId),
    db.execute<{ id: string; forgotten: ForgottenGrant[] }>(sql`
      with accepted as ${spent},
      closed as (
        update ${mfaResets}
        set ${bare(mfaResets.closedAt)} = now(), ${bare(mfaResets.outcome)} = 'finished'
        where ${and(openSql(userId), readySql)} and exists (select 1 from accepted)
        returning ${mfaResets.id}
      ),
      marked as (
        update ${users} set ${bare(users.mustSetUpMfa)} = true where ${users.id} = ${userId} and ${done}
      ),
      no_passkeys as (delete from ${passkeys} where ${passkeys.userId} = ${userId} and ${done}),
      no_app as (
        delete from ${authenticatorApps} where ${authenticatorApps.userId} = ${userId} and ${done}
      ),
      no_codes as (delete from ${recoveryCodes} where ${recoveryCodes.userId} = ${userId} and ${done}),
      signed_out as (delete from ${authSessions} where ${authSessions.userId} = ${userId} and ${done}),
      no_apps as (delete from ${oauthGrants} where ${oauthGrants.userId} = ${userId} and ${done}),
      no_pushes as (
        delete from ${pushSubscriptions} where ${pushSubscriptions.userId} = ${userId} and ${done}
      ),
      ${forgetConnectionsSql(userId, gate)}
      select closed.id, ${forgottenSql} as forgotten from closed`),
  ])
  return rows[0] ?? null
}
