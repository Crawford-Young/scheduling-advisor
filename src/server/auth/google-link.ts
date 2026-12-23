import 'server-only'
import { sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, authSessions, users } from '@/db/schema'
import { GOOGLE_CALENDAR_SCOPES } from '@/lib/google-calendar-scopes'
import { emailIsOn } from '@/server/email/send'
import { hasSecondStepSql } from '@/server/mfa/state'
import { bare, lockPerson } from '@/server/mfa/statements'

// Google as a way to sign in, added to an account and taken away again
// (docs/agents/auth-and-google.md). A plain module that takes a user id, so it
// is never `'use server'`. It never touches a connected calendar.

/** The `?error=` codes of a refused link. The first and last are the engine's own. */
export type LinkRefusal =
  'account_already_linked_to_different_user' | 'google_already_linked' | 'unable_to_link_account'

export interface GoogleLink {
  readonly userId: string
  /** From the cookie of the browser Google sent back, not from the trip's own state. */
  readonly sessionToken: string
  /** Google's own id for the account. */
  readonly googleId: string
}

const isGoogleOf = (userId: string): SQL =>
  sql`${accounts.userId} = ${userId} and ${accounts.provider} = 'google'`

/**
 * Adds the sign-in, only while that session is open and owes no second step.
 * The session's row is held until the new one is in, so a sign-out or a reset
 * comes either before, and nothing is added, or after. The person's row keeps
 * two answers at once from adding two. Answers null once it is added.
 */
export async function linkGoogleAccount(link: GoogleLink): Promise<LinkRefusal | null> {
  const { userId, sessionToken, googleId } = link
  const [, { rows: added }] = await db.batch([
    lockPerson(userId),
    db.execute(sql`
      with still_open as (
        select ${authSessions.userId} from ${authSessions}
        where ${authSessions.token} = ${sessionToken} and ${authSessions.userId} = ${userId}
          and ${authSessions.expiresAt} > now()
          and (${authSessions.mfaPassedAt} is not null or (
            not (${hasSecondStepSql(userId)}) and not exists (
              select 1 from ${users} where ${users.id} = ${userId} and ${users.mustSetUpMfa})))
        for share
      )
      insert into ${accounts}
        (${bare(accounts.userId)}, ${bare(accounts.type)}, ${bare(accounts.provider)},
          ${bare(accounts.providerAccountId)})
      select user_id, 'oidc', 'google', ${googleId} from still_open
      where not exists (select 1 from ${accounts} where ${isGoogleOf(userId)})
      on conflict do nothing
      returning ${bare(accounts.userId)}`),
  ])
  if (added.length > 0) return null

  const { rows } = await db.execute<{ taken: boolean; linked: boolean }>(sql`
    select
      exists (select 1 from ${accounts} where ${accounts.provider} = 'google'
        and ${accounts.providerAccountId} = ${googleId} and ${accounts.userId} <> ${userId}) as taken,
      exists (select 1 from ${accounts} where ${isGoogleOf(userId)}) as linked`)
  if (rows[0]!.taken) return 'account_already_linked_to_different_user'
  return rows[0]!.linked ? 'google_already_linked' : 'unable_to_link_account'
}

/** Why the sign-in has to stay: no other way in, or a calendar that only it holds. */
export type UnlinkRefusal = 'email' | 'calendar'

export interface GoogleSignInState {
  readonly linked: boolean
  /** Null when it can be unlinked, or there is nothing to unlink. */
  readonly held: UnlinkRefusal | null
}

/** SQL: an emailed code would sign this person in (`openEmailSession` in ./engine.ts). */
const emailSignsInSql = (userId: string): SQL => sql`(
  select count(*) = 1 and bool_and(holder.id = ${userId} and holder.email_is_verified)
  from ${users} holder
  where lower(holder.email) = (select lower(${users.email}) from ${users} where ${users.id} = ${userId}))`

/** SQL: a calendar connected through this sign-in, before calendars had a table of their own. */
const holdsCalendarSql = (userId: string): SQL => sql`exists (
  select 1 from ${accounts} where ${isGoogleOf(userId)}
    and string_to_array(${accounts.scope}, ' ')
      @> string_to_array(${GOOGLE_CALENDAR_SCOPES.join(' ')}, ' ')
    and ${accounts.refresh_token} is distinct from '')`

export async function googleSignInState(userId: string): Promise<GoogleSignInState> {
  const { rows } = await db.execute<{ linked: boolean; email: boolean; calendar: boolean }>(sql`
    select exists (select 1 from ${accounts} where ${isGoogleOf(userId)}) as linked,
      ${emailSignsInSql(userId)} as email, ${holdsCalendarSql(userId)} as calendar`)
  const { linked, email, calendar } = rows[0]!
  if (!linked) return { linked, held: null }
  if (!emailIsOn() || !email) return { linked, held: 'email' }
  return { linked, held: calendar ? 'calendar' : null }
}

/** Takes the sign-in away, with what allows it asked in the same statement. Null when it is gone. */
export async function unlinkGoogleAccount(userId: string): Promise<UnlinkRefusal | null> {
  if (emailIsOn()) {
    await db.batch([
      lockPerson(userId),
      db.execute(sql`delete from ${accounts} where ${isGoogleOf(userId)}
        and ${emailSignsInSql(userId)} and not ${holdsCalendarSql(userId)}`),
    ])
  }
  return (await googleSignInState(userId)).held
}
