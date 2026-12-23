import { and, eq, inArray, isNotNull, notExists, sql } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, connections } from '@/db/schema'
import type { ConnectionProvider } from '@/lib/connections'
import { hasCalendarScopes, stripCalendarScopes } from '@/lib/google-calendar-scopes'
import { logger } from '@/lib/logger'
import { TokenDecryptError, decryptToken, encryptToken } from '@/lib/token-crypto'

// The one reader and writer of `connections` (cybond-specs#63). A PLAIN
// server-only module, never 'use server': it returns live tokens, and every
// `userId` must come from a verified identity. Tokens are encrypted here and
// nowhere else, so no caller can store one in the clear.

const GOOGLE = 'google'

export type Connection = typeof connections.$inferSelect
type AccountRow = typeof accounts.$inferSelect

const ownedBy = (userId: string, provider: ConnectionProvider) =>
  and(eq(connections.userId, userId), eq(connections.provider, provider))

async function storedConnection(
  userId: string,
  provider: ConnectionProvider,
): Promise<Connection | null> {
  const row = await db.query.connections.findFirst({ where: ownedBy(userId, provider) })
  return row ?? null
}

/**
 * `userId`'s connection to `provider`, or null. A Google calendar connected
 * before this table existed is still in `accounts`: the first read copies it.
 */
export async function getConnection(
  userId: string,
  provider: ConnectionProvider,
): Promise<Connection | null> {
  const stored = await storedConnection(userId, provider)
  if (stored !== null || provider !== GOOGLE) return stored
  return (await copyGoogleGrant(userId)) ? storedConnection(userId, provider) : null
}

/** Re-encrypted, or null when there is none or it can never be read again. */
function reEncrypted(token: string | null, userId: string): string | null {
  if (token === null) return null
  try {
    return encryptToken(decryptToken(token))
  } catch (error) {
    // Only an unreadable ciphertext; a misconfigured key must surface as a 500.
    if (!(error instanceof TokenDecryptError)) throw error
    logger.warn({ userId }, 'A stored Google token is undecryptable and was not copied')
    return null
  }
}

/** Two sign-ins can hold a grant: the one with a refresh token wins. */
function calendarGrantOf(rows: readonly AccountRow[]): AccountRow | undefined {
  const granted = rows.filter((row) => hasCalendarScopes(row.scope))
  return granted.find((row) => row.refresh_token !== null) ?? granted[0]
}

/**
 * Copies a calendar grant out of `accounts`, leaving `accounts` as it was. One
 * with no readable refresh token becomes `reconnect_needed`, so it is never
 * dropped in silence. The access token stays behind: a plain sign-in overwrites
 * it with one that cannot reach the calendar, and the first call gets a new one.
 *
 * The insert reads the row under a lock, and only while it still holds the token
 * read here: a disconnect that lands first leaves nothing to copy, and one that
 * lands after deletes the copy. Answers whether there was a grant.
 */
async function copyGoogleGrant(userId: string): Promise<boolean> {
  const rows = await db.query.accounts.findMany({
    where: and(eq(accounts.userId, userId), eq(accounts.provider, GOOGLE)),
  })
  const grant = calendarGrantOf(rows)
  if (grant === undefined) return false
  const refreshToken = reEncrypted(grant.refresh_token, userId)
  const status = refreshToken === null ? 'reconnect_needed' : 'active'
  await db.execute(sql`
    INSERT INTO connections
      (user_id, provider, provider_account_id, refresh_token, scopes, status)
    SELECT user_id, provider, provider_account_id, ${refreshToken}::text, scope, ${status}::text
    FROM accounts
    WHERE user_id = ${userId} AND provider = ${GOOGLE}
      AND provider_account_id = ${grant.providerAccountId}
      AND scope = ${grant.scope}
      AND refresh_token IS NOT DISTINCT FROM ${grant.refresh_token}::text
    FOR UPDATE
    ON CONFLICT (user_id, provider) DO NOTHING
  `)
  return true
}

export interface NewConnection {
  readonly userId: string
  readonly provider: ConnectionProvider
  readonly providerAccountId: string
  /** In the clear: encrypted here. */
  readonly accessToken: string
  /** In the clear: encrypted here. */
  readonly refreshToken: string
  readonly expiresAt: Date | null
  /** What the provider says it granted, which replaces what was stored. */
  readonly scopes: string
}

interface SaveOptions {
  /** Take over a row that holds another account of the same provider. */
  readonly replaceAccount: boolean
}

/**
 * Stores a fresh grant and makes the connection `active`. False, with nothing
 * written, when another account is connected and `replaceAccount` is off.
 */
export async function saveConnection(
  { userId, provider, ...grant }: NewConnection,
  { replaceAccount }: SaveOptions,
): Promise<boolean> {
  const values = {
    ...grant,
    accessToken: encryptToken(grant.accessToken),
    refreshToken: encryptToken(grant.refreshToken),
    status: 'active' as const,
  }
  const saved = await db
    .insert(connections)
    .values({ userId, provider, ...values })
    .onConflictDoUpdate({
      target: [connections.userId, connections.provider],
      set: { ...values, updatedAt: new Date() },
      ...(replaceAccount
        ? {}
        : { setWhere: eq(connections.providerAccountId, grant.providerAccountId) }),
    })
    .returning({ id: connections.id })
  return saved.length > 0
}

/** The row as a request read it, so a write can tell whether a reconnect has replaced it. */
export type ReadConnection = Pick<Connection, 'id'> & { readonly refreshToken: string }

const stillHolds = ({ id, refreshToken }: ReadConnection) =>
  and(eq(connections.id, id), eq(connections.refreshToken, refreshToken))

/**
 * Drops the tokens of a grant that is gone and asks for a reconnect, only while
 * the row still holds the refresh token the failing request read (#193): a
 * reconnect that landed in between keeps its fresh tokens.
 */
export async function markReconnectNeeded(read: ReadConnection): Promise<void> {
  await db
    .update(connections)
    .set({
      accessToken: null,
      refreshToken: null,
      expiresAt: null,
      status: 'reconnect_needed',
      updatedAt: new Date(),
    })
    .where(stillHolds(read))
}

/** Stores a refreshed access token, only while the row still holds the grant it came from. */
export async function saveAccessToken(
  read: ReadConnection,
  accessToken: string,
  expiresAt: Date | null,
): Promise<void> {
  await db
    .update(connections)
    .set({ accessToken: encryptToken(accessToken), expiresAt, updatedAt: new Date() })
    .where(stillHolds(read))
}

export interface RotatedTokens {
  readonly accessToken: string
  readonly refreshToken: string
  readonly expiresAt: Date | null
}

/**
 * `saveAccessToken` for a provider whose refresh token is good once: stores both
 * new tokens under the same guard. False when the row no longer holds the grant
 * they came from, so the caller reads it again.
 */
export async function saveRotatedTokens(
  read: ReadConnection,
  { accessToken, refreshToken, expiresAt }: RotatedTokens,
): Promise<boolean> {
  const saved = await db
    .update(connections)
    .set({
      accessToken: encryptToken(accessToken),
      refreshToken: encryptToken(refreshToken),
      expiresAt,
      updatedAt: new Date(),
    })
    .where(stillHolds(read))
    .returning({ id: connections.id })
  return saved.length > 0
}

/**
 * Forgets `userId`'s Google calendar: deletes the connection and clears the
 * tokens and calendar scopes `accounts` still holds, so nothing copies it back.
 * `accounts` goes first in the one transaction, because `copyGoogleGrant` locks
 * its row. The sign-in itself stays.
 *
 * Answers the refresh tokens it forgot, still encrypted, for the caller to
 * revoke: one per Google account, and none for an account someone still has
 * connected, because Google's revoke ends the grant for all of them. It looks
 * after the delete, so of two people disconnecting at once the last one revokes.
 */
export async function deleteGoogleConnection(userId: string): Promise<string[]> {
  const signIns = await db.query.accounts.findMany({
    where: and(eq(accounts.userId, userId), eq(accounts.provider, GOOGLE)),
  })
  const forget = db
    .delete(connections)
    .where(ownedBy(userId, GOOGLE))
    .returning({ account: connections.providerAccountId, token: connections.refreshToken })
  const [first, ...rest] = signIns.map((row) =>
    db
      .update(accounts)
      .set({
        access_token: null,
        refresh_token: null,
        expires_at: null,
        scope: stripCalendarScopes(row.scope),
      })
      .where(
        and(
          eq(accounts.userId, userId),
          eq(accounts.provider, GOOGLE),
          eq(accounts.providerAccountId, row.providerAccountId),
        ),
      ),
  )
  // The row as deleted, so the token of a reconnect to the same account that
  // lands before the delete is revoked too.
  const deleted =
    first === undefined
      ? await forget
      : ((await db.batch([first, ...rest, forget])).at(-1) as Awaited<typeof forget>)

  const forgotten = new Map<string, string>()
  for (const { providerAccountId, refresh_token: token } of signIns) {
    if (token !== null) forgotten.set(providerAccountId, token)
  }
  for (const { account, token } of deleted) {
    if (token !== null) forgotten.set(account, token)
  }
  if (forgotten.size === 0) return []
  try {
    const inUse = await googleAccountsInUse([...forgotten.keys()])
    return [...forgotten].flatMap(([account, token]) => (inUse.has(account) ? [] : [token]))
  } catch (error) {
    // Already disconnected here. Revoking blind could cut off somebody else.
    logger.error({ err: error, userId }, 'Google accounts in use are unknown: nothing was revoked')
    return []
  }
}

/** Forgets `userId`'s Outlook calendar. Microsoft has no call that ends one app's grant. */
export async function deleteOutlookConnection(userId: string): Promise<void> {
  await db.delete(connections).where(ownedBy(userId, 'outlook'))
}

/**
 * Which of these Google accounts anyone has connected, a calendar not copied
 * yet included. Those are read first: one copied in between is in `connections`
 * by the second read.
 */
async function googleAccountsInUse(ids: readonly string[]): Promise<ReadonlySet<string>> {
  const uncopied = await db
    .select({ id: accounts.providerAccountId, scope: accounts.scope })
    .from(accounts)
    .where(
      and(
        eq(accounts.provider, GOOGLE),
        inArray(accounts.providerAccountId, ids),
        isNotNull(accounts.refresh_token),
        notExists(
          db
            .select({ id: connections.id })
            .from(connections)
            .where(and(eq(connections.userId, accounts.userId), eq(connections.provider, GOOGLE))),
        ),
      ),
    )
  const connected = await db
    .select({ id: connections.providerAccountId })
    .from(connections)
    .where(
      and(
        eq(connections.provider, GOOGLE),
        eq(connections.status, 'active'),
        inArray(connections.providerAccountId, ids),
      ),
    )
  const waiting = uncopied.filter(({ scope }) => hasCalendarScopes(scope))
  return new Set([...waiting, ...connected].map(({ id }) => id))
}
