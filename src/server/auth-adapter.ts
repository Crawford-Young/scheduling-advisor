import { DrizzleAdapter } from '@auth/drizzle-adapter'
import { and, eq, ne, notExists, sql } from 'drizzle-orm'
import type { Adapter, AdapterAccount } from 'next-auth/adapters'
import { db } from '@/db'
import { accounts, sessions, users, verificationTokens } from '@/db/schema'
import { encryptAccountTokenFields } from '@/lib/google-account-sync'
import { hasCalendarScopes } from '@/lib/google-calendar-scopes'
import { noteGoogleRefusal, OneGoogleAccountError } from '@/server/google-link-refusal'

const GOOGLE = 'google'

const baseAdapter = DrizzleAdapter(db, {
  usersTable: users,
  accountsTable: accounts,
  sessionsTable: sessions,
  verificationTokensTable: verificationTokens,
})

/** A bound text value in the insert's select list, named for its column. */
function text(value: string | null | undefined, column: string) {
  return sql<string | null>`cast(${value ?? null} as text)`.as(column)
}

/**
 * One Google account per person at sign-in (docs/agents/auth-and-google.md).
 * One batch, so one transaction: the person's users row is locked first, so a
 * second link for the same person waits until the first commits; the insert's
 * own snapshot is then taken and writes only while the person has no Google
 * account with another id. It returns the row it wrote, or none. The lock is
 * `for no key update`: it orders links, and leaves rows that reference the
 * person (a new session) free to be written meanwhile.
 */
async function linkGoogleAccount(account: AdapterAccount): Promise<boolean> {
  const { userId, providerAccountId } = account
  const otherGoogleAccount = db
    .select({ one: sql`1` })
    .from(accounts)
    .where(
      and(
        eq(accounts.userId, userId),
        eq(accounts.provider, GOOGLE),
        ne(accounts.providerAccountId, providerAccountId),
      ),
    )
  const [, written] = await db.batch([
    db.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('no key update'),
    db
      .insert(accounts)
      .select(
        db
          .select({
            userId: users.id,
            type: text(account.type, 'type'),
            provider: text(GOOGLE, 'provider'),
            providerAccountId: text(providerAccountId, 'provider_account_id'),
            refresh_token: text(account.refresh_token, 'refresh_token'),
            access_token: text(account.access_token, 'access_token'),
            expires_at: sql<number | null>`cast(${account.expires_at ?? null} as integer)`.as(
              'expires_at',
            ),
            token_type: text(account.token_type, 'token_type'),
            scope: text(account.scope, 'scope'),
            id_token: text(account.id_token, 'id_token'),
            session_state: text(
              typeof account.session_state === 'string' ? account.session_state : null,
              'session_state',
            ),
          })
          .from(users)
          .where(and(eq(users.id, userId), notExists(otherGoogleAccount))),
      )
      .returning({ providerAccountId: accounts.providerAccountId }),
  ])
  return written.length > 0
}

/**
 * The Auth.js adapter (src/auth.ts): Drizzle's, with tokens encrypted before a
 * link is stored, and a Google link refused when the person already has
 * another Google account. A refusal writes nothing and is noted for the route
 * (src/server/google-link-refusal.ts).
 */
export const authAdapter: Adapter = {
  ...baseAdapter,
  linkAccount: async (account) => {
    const stored = encryptAccountTokenFields(account)
    if (stored.provider !== GOOGLE) {
      await baseAdapter.linkAccount!(stored)
      return
    }
    if (await linkGoogleAccount(stored)) return
    const refusal = hasCalendarScopes(stored.scope) ? 'connect' : 'sign-in'
    noteGoogleRefusal(refusal)
    throw new OneGoogleAccountError(refusal)
  },
}
