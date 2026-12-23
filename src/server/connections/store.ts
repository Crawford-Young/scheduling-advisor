import { createHash } from 'node:crypto'
import { and, eq, inArray, ne, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, connections } from '@/db/schema'
import type { ConnectionProvider, ConnectionStatus } from '@/lib/connections'
import { hasCalendarScopes, stripCalendarScopes } from '@/lib/google-calendar-scopes'
import { logger } from '@/lib/logger'
import { TokenDecryptError, decryptToken, encryptToken } from '@/lib/token-crypto'

// The one reader and writer of `connections` (cybond-specs#63). A PLAIN
// server-only module, never 'use server': it returns live tokens, and every
// `userId` must come from a verified identity. Tokens are encrypted here and
// nowhere else, so no caller can store one in the clear.
//
// `connections` holds only what a connect of its own wrote. A Google calendar
// connected through a sign-in lives in `accounts`, and is read there each time:
// nothing copies it, so the two can never disagree.
//
// A stored token never goes into a query as a value (writes compare
// fingerprints), and no database error leaves here with its query or values.

const GOOGLE = 'google'
const MS_PER_SECOND = 1000
const SQLSTATE = /^[0-9A-Z]{5}$/

type AccountRow = typeof accounts.$inferSelect

/** Tokens are still encrypted, and null whenever a reconnect is needed. */
export interface Connection {
  /** Null while the grant is still in `accounts`. */
  readonly id: string | null
  readonly userId: string
  readonly provider: ConnectionProvider
  readonly providerAccountId: string
  readonly accessToken: string | null
  readonly refreshToken: string | null
  readonly expiresAt: Date | null
  readonly scopes: string
  readonly status: ConnectionStatus
}

/** A failed query, by its SQLSTATE alone: the driver's own error quotes the values it sent. */
export class ConnectionStoreError extends Error {
  constructor(readonly code: string | null) {
    super(`A connection query failed (SQLSTATE ${code ?? 'unknown'})`)
    this.name = 'ConnectionStoreError'
  }
}

function sqlState(error: unknown): string | null {
  const { code, cause } = (error ?? {}) as { code?: unknown; cause?: unknown }
  if (typeof code === 'string' && SQLSTATE.test(code)) return code
  return cause === undefined ? null : sqlState(cause)
}

/** Runs a query. Its error is replaced, never wrapped, so nothing that logs it can print a value. */
async function run<T>(query: PromiseLike<T>): Promise<T> {
  try {
    return await query
  } catch (error) {
    throw new ConnectionStoreError(sqlState(error))
  }
}

const ownedBy = (userId: string, provider: ConnectionProvider) =>
  and(eq(connections.userId, userId), eq(connections.provider, provider))

const googleSignInsOf = (userId: string) =>
  run(
    db.query.accounts.findMany({
      where: and(eq(accounts.userId, userId), eq(accounts.provider, GOOGLE)),
    }),
  )

const isGoogleSignIn = (userId: string, providerAccountId: string) =>
  and(
    eq(accounts.userId, userId),
    eq(accounts.provider, GOOGLE),
    eq(accounts.providerAccountId, providerAccountId),
  )

/** False for a token no current key opens. A misconfigured key must surface as a 500. */
function isReadable(token: string): boolean {
  try {
    decryptToken(token)
    return true
  } catch (error) {
    if (!(error instanceof TokenDecryptError)) throw error
    return false
  }
}

/**
 * The connection as a caller may use it. One whose refresh token cannot be read
 * asks for a reconnect without a write, because the key may be right again on
 * the next read.
 */
function asUsable(connection: Connection): Connection {
  const { accessToken, refreshToken, userId } = connection
  if (refreshToken !== null && isReadable(refreshToken)) {
    if (accessToken === null || isReadable(accessToken)) return connection
    return { ...connection, accessToken: null, expiresAt: null }
  }
  if (refreshToken !== null) logger.warn({ userId }, 'A stored calendar token cannot be read')
  return {
    ...connection,
    accessToken: null,
    refreshToken: null,
    expiresAt: null,
    status: 'reconnect_needed',
  }
}

function fromAccountRow(row: AccountRow): Connection {
  return asUsable({
    id: null,
    userId: row.userId,
    provider: GOOGLE,
    providerAccountId: row.providerAccountId,
    accessToken: row.access_token || null,
    refreshToken: row.refresh_token,
    expiresAt: row.expires_at === null ? null : new Date(row.expires_at * MS_PER_SECOND),
    scopes: row.scope ?? '',
    status: 'active',
  })
}

/**
 * The calendar a sign-in connected, or null. An empty token is a calendar that
 * was disconnected, and none at all one that stopped working. Of two sign-ins
 * that hold the calendar permission, the one that works wins.
 */
async function signInConnection(userId: string): Promise<Connection | null> {
  const held = (await googleSignInsOf(userId))
    .filter((row) => hasCalendarScopes(row.scope) && row.refresh_token !== '')
    .sort((a, b) => a.providerAccountId.localeCompare(b.providerAccountId))
    .map(fromAccountRow)
  return held.find(({ status }) => status === 'active') ?? held[0] ?? null
}

/**
 * `userId`'s connection to `provider`, or null. Only reads. A Google calendar
 * connected through a sign-in is found in `accounts`, unless a connect of its
 * own holds a grant that works.
 */
export async function getConnection(
  userId: string,
  provider: ConnectionProvider,
): Promise<Connection | null> {
  const row = await run(db.query.connections.findFirst({ where: ownedBy(userId, provider) }))
  const own = row === undefined ? null : asUsable(row)
  if (provider !== GOOGLE || own?.status === 'active') return own
  const signIn = await signInConnection(userId)
  return own === null || signIn?.status === 'active' ? signIn : own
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

/**
 * Stores a fresh grant and makes the connection `active`. False, with nothing
 * written, when another account of the same provider is connected.
 */
export async function saveConnection({
  userId,
  provider,
  ...grant
}: NewConnection): Promise<boolean> {
  const connected = await getConnection(userId, provider)
  if (connected !== null && connected.providerAccountId !== grant.providerAccountId) return false
  const values = {
    ...grant,
    accessToken: encryptToken(grant.accessToken),
    refreshToken: encryptToken(grant.refreshToken),
    status: 'active' as const,
  }
  const saved = await run(
    db
      .insert(connections)
      .values({ userId, provider, ...values })
      .onConflictDoUpdate({
        target: [connections.userId, connections.provider],
        set: { ...values, updatedAt: new Date() },
        // Another account may have connected since the read above.
        setWhere: eq(connections.providerAccountId, grant.providerAccountId),
      })
      .returning({ id: connections.id }),
  )
  return saved.length > 0
}

/** What a request read, so a write can tell whether a reconnect has replaced it. */
export interface ReadConnection extends Pick<Connection, 'id' | 'userId' | 'providerAccountId'> {
  /** Still encrypted. */
  readonly refreshToken: string
}

/** Whether a column still holds `token`, without sending the token. */
const holdsToken = (column: AnyColumn, token: string): SQL =>
  sql`encode(sha256(convert_to(${column}, 'UTF8')), 'hex') = ${createHash('sha256').update(token).digest('hex')}`

const connectionStillHolds = (id: string, { refreshToken }: ReadConnection) =>
  and(eq(connections.id, id), holdsToken(connections.refreshToken, refreshToken))

const signInStillHolds = ({ userId, providerAccountId, refreshToken }: ReadConnection) =>
  and(isGoogleSignIn(userId, providerAccountId), holdsToken(accounts.refresh_token, refreshToken))

/**
 * Drops the tokens of a grant the provider refused and asks for a reconnect,
 * only while the row still holds the refresh token the failing request read
 * (#193): a reconnect that landed in between keeps its fresh tokens. A sign-in
 * keeps its scopes, so the person is told rather than shown "Not connected".
 */
export async function markReconnectNeeded(read: ReadConnection): Promise<void> {
  if (read.id === null) {
    await run(
      db
        .update(accounts)
        .set({ access_token: null, refresh_token: null, expires_at: null })
        .where(signInStillHolds(read)),
    )
    return
  }
  await run(
    db
      .update(connections)
      .set({
        accessToken: null,
        refreshToken: null,
        expiresAt: null,
        status: 'reconnect_needed',
        updatedAt: new Date(),
      })
      .where(connectionStillHolds(read.id, read)),
  )
}

/** Stores a refreshed access token, only while the row still holds the grant it came from. */
export async function saveAccessToken(
  read: ReadConnection,
  accessToken: string,
  expiresAt: Date | null,
): Promise<void> {
  const encrypted = encryptToken(accessToken)
  if (read.id === null) {
    await run(
      db
        .update(accounts)
        .set({
          access_token: encrypted,
          expires_at: expiresAt && Math.floor(expiresAt.getTime() / MS_PER_SECOND),
        })
        .where(signInStillHolds(read)),
    )
    return
  }
  await run(
    db
      .update(connections)
      .set({ accessToken: encrypted, expiresAt, updatedAt: new Date() })
      .where(connectionStillHolds(read.id, read)),
  )
}

/**
 * Makes the sign-in that has just been given the calendar the person's one
 * Google calendar: an earlier connection goes, and their other Google sign-ins
 * stop counting as one. Those keep their tokens, so a disconnect still revokes them.
 */
export async function takeSignInCalendar(userId: string, providerAccountId: string): Promise<void> {
  const others = (await googleSignInsOf(userId)).filter(
    (row) => row.providerAccountId !== providerAccountId && hasCalendarScopes(row.scope),
  )
  await run(
    db.batch([
      db.delete(connections).where(ownedBy(userId, GOOGLE)),
      ...others.map((row) =>
        db
          .update(accounts)
          .set({ scope: stripCalendarScopes(row.scope) })
          .where(isGoogleSignIn(userId, row.providerAccountId)),
      ),
    ]),
  )
}

/** What a disconnect left for the caller to end at Google. */
export interface ForgottenGoogle {
  /** Refresh tokens to revoke, still encrypted. */
  readonly tokens: readonly string[]
  /** True when nobody could say whether someone else has the account, so nothing may be revoked. */
  readonly unknown: boolean
}

/**
 * Forgets `userId`'s Google calendar: deletes the connection and clears the
 * tokens and calendar scopes in `accounts`, in one transaction. The sign-in
 * itself stays.
 *
 * Answers the refresh tokens it forgot for the caller to revoke: one per Google
 * account, and none for an account someone still has connected, because Google's
 * revoke ends the grant for all of them. It looks after the delete, so of two
 * people disconnecting at once the last one revokes.
 */
export async function deleteGoogleConnection(userId: string): Promise<ForgottenGoogle> {
  const signIns = await googleSignInsOf(userId)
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
      .where(isGoogleSignIn(userId, row.providerAccountId)),
  )
  // The row as deleted, so the token of a reconnect to the same account that
  // lands before the delete is revoked too.
  const deleted =
    first === undefined
      ? await run(forget)
      : ((await run(db.batch([first, ...rest, forget]))).at(-1) as Awaited<typeof forget>)

  const forgotten = new Map<string, string>()
  for (const { providerAccountId, refresh_token: token } of signIns) {
    if (token) forgotten.set(providerAccountId, token)
  }
  for (const { account, token } of deleted) {
    if (token !== null) forgotten.set(account, token)
  }
  if (forgotten.size === 0) return { tokens: [], unknown: false }
  try {
    const inUse = await googleAccountsInUse([...forgotten.keys()])
    const unused = [...forgotten].filter(([account]) => !inUse.has(account))
    return { tokens: unused.map(([, token]) => token), unknown: false }
  } catch (error) {
    // Already disconnected here. Revoking blind could cut off somebody else.
    logger.error({ err: error, userId }, 'Google accounts in use are unknown: nothing was revoked')
    return { tokens: [], unknown: true }
  }
}

/** Which of these Google accounts anyone has connected, through a sign-in or on its own. */
async function googleAccountsInUse(ids: readonly string[]): Promise<ReadonlySet<string>> {
  const signIns = await run(
    db
      .select({ id: accounts.providerAccountId, scope: accounts.scope })
      .from(accounts)
      .where(
        and(
          eq(accounts.provider, GOOGLE),
          inArray(accounts.providerAccountId, ids),
          ne(accounts.refresh_token, ''),
        ),
      ),
  )
  const connected = await run(
    db
      .select({ id: connections.providerAccountId })
      .from(connections)
      .where(
        and(
          eq(connections.provider, GOOGLE),
          eq(connections.status, 'active'),
          inArray(connections.providerAccountId, ids),
        ),
      ),
  )
  const withCalendar = signIns.filter(({ scope }) => hasCalendarScopes(scope))
  return new Set([...withCalendar, ...connected].map(({ id }) => id))
}

/**
 * Whether anyone, the person asking included, signs in with this Google account
 * or has it connected. Google keeps one grant per account, so ending a grant
 * nobody stored is safe only when this is false.
 */
export async function isGoogleAccountHeld(providerAccountId: string): Promise<boolean> {
  const [signIn, connection] = await Promise.all([
    run(
      db.query.accounts.findFirst({
        columns: { userId: true },
        where: and(
          eq(accounts.provider, GOOGLE),
          eq(accounts.providerAccountId, providerAccountId),
        ),
      }),
    ),
    run(
      db.query.connections.findFirst({
        columns: { id: true },
        where: and(
          eq(connections.provider, GOOGLE),
          eq(connections.providerAccountId, providerAccountId),
        ),
      }),
    ),
  ])
  return signIn !== undefined || connection !== undefined
}
