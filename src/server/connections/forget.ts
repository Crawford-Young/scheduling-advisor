import { and, eq, ne, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, connections } from '@/db/schema'
import {
  GOOGLE_CALENDAR_SCOPES,
  GOOGLE_IMPORT_SCOPES,
  LEGACY_CALENDAR_SCOPES,
} from '@/lib/google-calendar-scopes'
import { endStoredGrant } from './google-revoke'

// Forgetting every outside account a person connected, as part of someone
// else's statement (the reset, docs/agents/mfa.md), and ending the grants
// afterwards. A PLAIN server-only module, never 'use server'.

const GOOGLE = 'google'

const CALENDAR_SCOPES: readonly string[] = [
  ...GOOGLE_CALENDAR_SCOPES,
  ...GOOGLE_IMPORT_SCOPES,
  ...LEGACY_CALENDAR_SCOPES,
]

export interface ForgottenGrant {
  readonly account: string
  /** Still encrypted. */
  readonly token: string
}

/** First in the batch: a disconnect takes these rows before the connection too, so the two never deadlock. */
export function lockSignIns(userId: string) {
  return db
    .select({ id: accounts.providerAccountId })
    .from(accounts)
    .where(eq(accounts.userId, userId))
    .for('update')
}

/**
 * CTEs, for a statement that has one named `gate`: when that has a row, every
 * connection goes, and every token and calendar scope a sign-in row still
 * holds. The sign-ins themselves stay. `forgottenSql` is what they gave up.
 */
export function forgetConnectionsSql(userId: string, gate: SQL): SQL {
  const kept = sql`array(select s from unnest(string_to_array(${accounts.scope}, ' ')) as s
    where s <> '' and s <> all(${scopeList()}))`
  return sql`
    held as (
      select ${accounts.providerAccountId} as account, ${accounts.refresh_token} as token
      from ${accounts}
      where ${and(eq(accounts.userId, userId), eq(accounts.provider, GOOGLE), ne(accounts.refresh_token, ''))}
        and exists (select 1 from ${gate})
    ),
    emptied as (
      update ${accounts}
      set access_token = null, refresh_token = null, expires_at = null,
        scope = array_to_string(${kept}, ' ')
      where ${eq(accounts.userId, userId)} and exists (select 1 from ${gate})
    ),
    disconnected as (
      delete from ${connections}
      where ${eq(connections.userId, userId)} and exists (select 1 from ${gate})
      returning ${connections.provider} as provider, ${connections.providerAccountId} as account,
        ${connections.refreshToken} as token
    )`
}

/** SQL: the Google grants the CTEs above gave up, as JSON; a connection's token last, so it wins. */
export const forgottenSql: SQL = sql`coalesce((
  select json_agg(json_build_object('account', account, 'token', token) order by last)
  from (
    select account, token, false as last from held
    union all
    select account, token, true from disconnected
    where provider = ${GOOGLE} and token is not null
  ) as given_up), '[]'::json)`

/** Ends at Google the grants just forgotten, sparing an account someone else has connected. */
export async function revokeForgotten(
  userId: string,
  forgotten: readonly ForgottenGrant[],
): Promise<void> {
  // One per account, the last one: a connection's token wins over its sign-in's.
  const byAccount = new Map(forgotten.map(({ account, token }) => [account, token]))
  await Promise.all(
    [...byAccount].map(([providerAccountId, token]) =>
      endStoredGrant(userId, { providerAccountId, token }),
    ),
  )
}

function scopeList(): SQL {
  return sql`array[${sql.join(
    CALENDAR_SCOPES.map((scope) => sql`${scope}`),
    sql`, `,
  )}]::text[]`
}
