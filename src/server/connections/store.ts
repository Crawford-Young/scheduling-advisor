import { createHash } from 'node:crypto'
import { and, eq, exists, isNull, ne, or, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, connections } from '@/db/schema'
import type { ConnectionProvider, ConnectionStatus } from '@/lib/connections'
import {
  GOOGLE_CALENDAR_SCOPES,
  hasCalendarScopes,
  stripCalendarScopes,
} from '@/lib/google-calendar-scopes'
import { logger } from '@/lib/logger'
import { TokenDecryptError, decryptToken, encryptToken } from '@/lib/token-crypto'
import { deselectAll, detachAll } from '@/server/google-import/stop'
import { lockPerson } from '@/server/person-lock'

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
/** A connection whose grant has ended. */
const NO_GRANT = {
  accessToken: null,
  refreshToken: null,
  expiresAt: null,
  status: 'reconnect_needed',
} as const
/** The same for a sign-in: its scopes stay, so it reads as a calendar that stopped working. */
const NO_SIGN_IN_GRANT = { access_token: null, refresh_token: null, expires_at: null } as const
const MAX_CAUSES = 10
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
  /** Missing while the grant is still in `accounts`. */
  readonly updatedAt?: Date
}

/** A failed query, by its SQLSTATE alone: the driver's own error quotes the values it sent. */
export class ConnectionStoreError extends Error {
  constructor(readonly code: string | null) {
    super(`A connection query failed (SQLSTATE ${code ?? 'unknown'})`)
    this.name = 'ConnectionStoreError'
  }
}

function sqlState(error: unknown): string | null {
  let current = error
  // Bounded: an error can name itself as its cause.
  for (let depth = 0; depth < MAX_CAUSES; depth += 1) {
    const { code, cause } = (current ?? {}) as { code?: unknown; cause?: unknown }
    if (typeof code === 'string' && SQLSTATE.test(code)) return code
    current = cause
  }
  return null
}

/** Runs a query. Its error is replaced, never wrapped, so nothing that logs it can print a value. */
export async function run<T>(query: PromiseLike<T>): Promise<T> {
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
 * connected through a sign-in is found in `accounts`, until a connect of its own
 * stores a row here: from then on that row is the truth, working or not.
 */
export async function getConnection(
  userId: string,
  provider: ConnectionProvider,
): Promise<Connection | null> {
  const row = await run(db.query.connections.findFirst({ where: ownedBy(userId, provider) }))
  const own = row === undefined ? null : asUsable(row)
  return provider !== GOOGLE || own !== null ? own : signInConnection(userId)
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
 * written, when another account of the same provider is connected. One that
 * waits for a reconnect does not stand in the way of a Google account the person
 * signs in with: that one takes its place.
 *
 * A calendar the same Google account's sign-in held goes in the same transaction,
 * so the grant is stored once. Calendars picked for import from another account stop
 * there too, as a disconnect that keeps the rows stops them. With none on record they
 * came from a sign-in: one whose grant ended was left without its scopes at one time.
 */
export async function saveConnection({
  userId,
  provider,
  ...grant
}: NewConnection): Promise<boolean> {
  const connected = await getConnection(userId, provider)
  const signIns = provider === GOOGLE ? await googleSignInsOf(userId) : []
  const signIn = signIns.find((row) => row.providerAccountId === grant.providerAccountId)
  const sameAccount = eq(connections.providerAccountId, grant.providerAccountId)
  const replaceable =
    signIn === undefined ? sameAccount : or(sameAccount, eq(connections.status, 'reconnect_needed'))
  const replaces = connected !== null && connected.providerAccountId !== grant.providerAccountId
  if (replaces && (signIn === undefined || connected.status === 'active')) return false
  const now = new Date()
  const values = {
    ...grant,
    accessToken: encryptToken(grant.accessToken),
    refreshToken: encryptToken(grant.refreshToken),
    status: 'active' as const,
  }
  const save = db
    .insert(connections)
    .values({ userId, provider, ...values })
    .onConflictDoUpdate({
      target: [connections.userId, connections.provider],
      set: { ...values, updatedAt: now },
      // Another account may have connected since the read above.
      setWhere: replaceable,
    })
    .returning({ id: connections.id })
  const stored = exists(
    db
      .select()
      .from(connections)
      .where(and(ownedBy(userId, provider), sameAccount)),
  )
  const clearSignIn =
    signIn !== undefined && hasCalendarScopes(signIn.scope)
      ? [
          db
            .update(accounts)
            .set({ ...NO_SIGN_IN_GRANT, scope: stripCalendarScopes(signIn.scope) })
            .where(and(isGoogleSignIn(userId, grant.providerAccountId), stored)),
        ]
      : []
  const pickedElsewhere = replaces || (connected === null && signIn === undefined)
  const stopImport = pickedElsewhere
    ? [deselectAll(userId, now, provider, stored), ...detachAll(userId, now, { provider }, stored)]
    : []
  const [, saved] = await run(db.batch([lockPerson(userId), save, ...clearSignIn, ...stopImport]))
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
    await run(db.update(accounts).set(NO_SIGN_IN_GRANT).where(signInStillHolds(read)))
    return
  }
  await run(
    db
      .update(connections)
      .set({ ...NO_GRANT, updatedAt: new Date() })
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

/** What a request read of a connection whose refresh token is good once. */
export interface RotatingRead extends ReadConnection {
  readonly id: string
  /** Every grant stored sets a new one, so it also names the grant that was read. */
  readonly updatedAt: Date
}

/**
 * `markReconnectNeeded` for a provider whose refresh token is good once. A refusal
 * may only mean that another run spent the token, so the row keeps its `updatedAt`:
 * by it, `saveRotatedTokens` knows the grant that run is about to replace.
 */
export async function markRefreshRefused(read: RotatingRead): Promise<void> {
  await run(db.update(connections).set(NO_GRANT).where(connectionStillHolds(read.id, read)))
}

/**
 * Whether the row is the one `markRefreshRefused` left of the grant that was read.
 * A disconnect deletes the row, and a reconnect sets a new `updatedAt`, so neither
 * passes. The column holds microseconds and a `Date` milliseconds.
 */
const refusedSince = ({ id, updatedAt }: RotatingRead) =>
  and(
    eq(connections.id, id),
    eq(connections.status, 'reconnect_needed'),
    sql`date_trunc('milliseconds', ${connections.updatedAt}) = ${updatedAt.toISOString()}::timestamptz`,
  )

export interface RotatedTokens {
  readonly accessToken: string
  readonly refreshToken: string
  readonly expiresAt: Date | null
}

/**
 * `saveAccessToken` for a provider whose refresh token is good once: stores both
 * new tokens over the grant they came from, also when another run's refusal has
 * dropped it meanwhile. False when the person has disconnected or connected again,
 * or another run has saved its tokens, so the caller reads the row again.
 */
export async function saveRotatedTokens(
  read: RotatingRead,
  { accessToken, refreshToken, expiresAt }: RotatedTokens,
): Promise<boolean> {
  const saved = await run(
    db
      .update(connections)
      .set({
        accessToken: encryptToken(accessToken),
        refreshToken: encryptToken(refreshToken),
        expiresAt,
        status: 'active',
        updatedAt: new Date(),
      })
      .where(or(connectionStillHolds(read.id, read), refusedSince(read)))
      .returning({ id: connections.id }),
  )
  return saved.length > 0
}

/**
 * Stores what a sign-in that was given the calendar brought (`updates`), and makes it
 * the person's one Google calendar: an earlier connection goes, and their other Google
 * sign-ins stop counting as one. Those keep their tokens, so a disconnect still revokes them.
 * Calendars picked for import stop, as `saveConnection` stops them, only when they came
 * from another account: the one in use until now, or a connection stored since.
 * One transaction: written on its own, the sign-in would be the one in use by the time
 * a failed stop was tried again, and the other account's calendars would stay picked.
 * Answers the grant of a dropped connection to another Google account, for the
 * caller to end; the same account's is the one the sign-in now holds.
 */
export async function takeSignInCalendar(
  userId: string,
  providerAccountId: string,
  updates: Partial<typeof accounts.$inferInsert>,
): Promise<RevocableGrant | null> {
  const inUse = (await getConnection(userId, GOOGLE))?.providerAccountId ?? null
  const others = (await googleSignInsOf(userId)).filter(
    (row) => row.providerAccountId !== providerAccountId && hasCalendarScopes(row.scope),
  )
  const now = new Date()
  const another = exists(
    db
      .select()
      .from(connections)
      .where(and(ownedBy(userId, GOOGLE), ne(connections.providerAccountId, providerAccountId))),
  )
  const when = inUse === null || inUse === providerAccountId ? another : undefined
  // The import stops before the connection goes: `another` looks at it.
  const first = [
    lockPerson(userId),
    deselectAll(userId, now, GOOGLE, when),
    ...detachAll(userId, now, { provider: GOOGLE }, when),
  ] as const
  const results = await run(
    db.batch([
      ...first,
      db.delete(connections).where(ownedBy(userId, GOOGLE)).returning({
        providerAccountId: connections.providerAccountId,
        token: connections.refreshToken,
      }),
      db.update(accounts).set(updates).where(isGoogleSignIn(userId, providerAccountId)),
      ...others.map((row) =>
        db
          .update(accounts)
          .set({ scope: stripCalendarScopes(row.scope) })
          .where(isGoogleSignIn(userId, row.providerAccountId)),
      ),
    ]),
  )
  const [dropped] = results[first.length] as HeldToken[]
  if (dropped === undefined || dropped.providerAccountId === providerAccountId) return null
  return onePerAccount([dropped])[0] ?? null
}

/** One of a grant's tokens. Any that still works ends the whole grant. */
export interface GrantToken {
  readonly token: string
  /** Whether it is an access token, which runs out within the hour while the grant lives on. */
  readonly isAccessToken?: true
}

/** One Google account's grant, for a caller to end at Google. */
export interface RevocableGrant {
  readonly providerAccountId: string
  /**
   * In the order to try them: one may have stopped working while another still does.
   * None for a sign-in Cybond holds no token of, which Google may list all the same.
   */
  readonly tokens: readonly GrantToken[]
}

interface HeldToken extends Pick<GrantToken, 'isAccessToken'> {
  readonly providerAccountId: string
  readonly token: string | null
}

/** One grant per Google account, with every token held for it, in the order given. */
function onePerAccount(held: readonly HeldToken[]): readonly RevocableGrant[] {
  const grants = new Map<string, readonly GrantToken[]>()
  for (const { providerAccountId, token, ...kind } of held) {
    if (!token) continue
    grants.set(providerAccountId, [...(grants.get(providerAccountId) ?? []), { token, ...kind }])
  }
  return [...grants].map(([providerAccountId, tokens]) => ({ providerAccountId, tokens }))
}

type SignInTokens = Pick<AccountRow, 'providerAccountId' | 'refresh_token' | 'access_token'>

/** A Google sign-in's own tokens, the one that lasts first. */
const tokensOf = ({
  providerAccountId,
  refresh_token,
  access_token,
}: SignInTokens): readonly HeldToken[] => [
  { providerAccountId, token: refresh_token },
  { providerAccountId, token: access_token, isAccessToken: true },
]

/**
 * Every Google grant of `userId`, one per Google account, the tokens as stored: for
 * deleting an account, which ends them at Google once these rows are gone. Changes
 * nothing, so a deletion that fails leaves the calendar connected.
 */
export async function readGoogleGrants(userId: string): Promise<readonly RevocableGrant[]> {
  const [signIns, connected] = await Promise.all([
    googleSignInsOf(userId),
    run(db.query.connections.findFirst({ where: ownedBy(userId, GOOGLE) })),
  ])
  const grants = onePerAccount([
    ...(connected
      ? [{ providerAccountId: connected.providerAccountId, token: connected.refreshToken }]
      : []),
    ...signIns.flatMap(tokensOf),
  ])
  const withTokens = new Set(grants.map(({ providerAccountId }) => providerAccountId))
  // A disconnect clears a sign-in's tokens, and Google may not have ended its grant.
  const withoutTokens = signIns
    .filter(({ providerAccountId }) => !withTokens.has(providerAccountId))
    .map(({ providerAccountId }) => ({ providerAccountId, tokens: [] }))
  return [...grants, ...withoutTokens]
}

/** Whether a sign-in has, or had, the calendar: a plain one holds no refresh token. */
const holdsCalendar = (signIn: { readonly scope: AnyColumn; readonly refresh_token: AnyColumn }) =>
  or(
    ne(signIn.refresh_token, ''),
    and(
      ...GOOGLE_CALENDAR_SCOPES.map(
        (scope) => sql`${scope} = any(string_to_array(${signIn.scope}, ' '))`,
      ),
    ),
  )

/**
 * Drops every Google calendar grant of `userId`, the connection's and those of their
 * sign-ins, in one transaction. A plain sign-in keeps its token: Google goes on listing
 * Cybond for it, and deleting the account can end it while that token still works
 * (about an hour). Not so when it is the same Google account as a dropped grant: Google
 * keeps one grant per account, so ending that one ends the sign-in's too. The account
 * the calendar was on stays on record as one that needs a reconnect until
 * `forgetGoogleConnection`, so calendars still picked for import are known to be that
 * account's.
 *
 * Answers the grants it dropped, their tokens still encrypted, one per Google
 * account. Whether one may be ended at Google is for `endStoredGrant` to find out.
 */
export async function dropGoogleGrants(userId: string): Promise<readonly RevocableGrant[]> {
  // Read and locked by each update itself: a refreshed token is stored, and a plain
  // sign-in saved, without the person's lock.
  const before = db
    .select({ id: connections.id, token: connections.refreshToken })
    .from(connections)
    .where(ownedBy(userId, GOOGLE))
    .for('update')
    .as('before')
  const isOwnSignIn = and(eq(accounts.userId, userId), eq(accounts.provider, GOOGLE))
  // Every sign-in, and a `with`: which of them have a calendar is asked of the locked
  // rows. Asked inside, or of a subquery, a connect being saved could be missed.
  const signIns = db.$with('sign_ins').as(
    db
      .select({
        providerAccountId: accounts.providerAccountId,
        scope: accounts.scope,
        refresh_token: accounts.refresh_token,
        access_token: accounts.access_token,
      })
      .from(accounts)
      .where(isOwnSignIn)
      .for('update'),
  )
  const [, connection, calendars, plain] = await run(
    db.batch([
      lockPerson(userId),
      db
        .update(connections)
        .set({ ...NO_GRANT, updatedAt: new Date() })
        .from(before)
        .where(eq(connections.id, before.id))
        .returning({ providerAccountId: connections.providerAccountId, token: before.token }),
      db
        .with(signIns)
        .update(accounts)
        .set(NO_SIGN_IN_GRANT)
        .from(signIns)
        .where(
          and(
            isOwnSignIn,
            eq(accounts.providerAccountId, signIns.providerAccountId),
            holdsCalendar(signIns),
          ),
        )
        .returning({
          providerAccountId: signIns.providerAccountId,
          refresh_token: signIns.refresh_token,
          access_token: signIns.access_token,
        }),
      // What is left of the sign-ins: the plain ones' access tokens.
      db
        .select({
          providerAccountId: accounts.providerAccountId,
          refresh_token: accounts.refresh_token,
          access_token: accounts.access_token,
        })
        .from(accounts)
        .where(isOwnSignIn),
    ]),
  )
  const dropped = [...connection, ...calendars.flatMap(tokensOf)]
  const ending = new Set(
    dropped.filter(({ token }) => token).map(({ providerAccountId }) => providerAccountId),
  )
  // A plain sign-in with an account whose grant ends has one more token to try.
  const alsoTried = plain.filter(({ providerAccountId }) => ending.has(providerAccountId))
  return onePerAccount([...dropped, ...alsoTried.flatMap(tokensOf)])
}

/**
 * Forgets which Google calendar `userId` had: deletes the connection and takes the
 * calendar scopes off their sign-ins, which stay. The last step of a disconnect,
 * once the import has stopped. One connected since the grants were dropped holds a
 * refresh token, and is left alone.
 */
export async function forgetGoogleConnection(userId: string): Promise<void> {
  const signIns = await googleSignInsOf(userId)
  await run(
    db.batch([
      lockPerson(userId),
      db.delete(connections).where(and(ownedBy(userId, GOOGLE), isNull(connections.refreshToken))),
      ...signIns
        .filter((row) => hasCalendarScopes(row.scope))
        .map((row) =>
          db
            .update(accounts)
            .set({ scope: stripCalendarScopes(row.scope) })
            .where(
              and(isGoogleSignIn(userId, row.providerAccountId), isNull(accounts.refresh_token)),
            ),
        ),
    ]),
  )
}

/** Whether anyone has a calendar of this Google account connected, through a sign-in or on its own. */
export async function isGoogleCalendarInUse(providerAccountId: string): Promise<boolean> {
  const signIns = await run(
    db
      .select({ scope: accounts.scope })
      .from(accounts)
      .where(
        and(
          eq(accounts.provider, GOOGLE),
          eq(accounts.providerAccountId, providerAccountId),
          ne(accounts.refresh_token, ''),
        ),
      ),
  )
  if (signIns.some(({ scope }) => hasCalendarScopes(scope))) return true
  const connected = await run(
    db
      .select({ id: connections.id })
      .from(connections)
      .where(
        and(
          eq(connections.provider, GOOGLE),
          eq(connections.status, 'active'),
          eq(connections.providerAccountId, providerAccountId),
        ),
      )
      .limit(1),
  )
  return connected.length > 0
}

/** Forgets `userId`'s Outlook calendar. Microsoft has no call that ends one app's grant. */
export async function deleteOutlookConnection(userId: string): Promise<void> {
  await run(
    db.batch([lockPerson(userId), db.delete(connections).where(ownedBy(userId, 'outlook'))]),
  )
}

/**
 * Asks everyone who has this Google account connected to reconnect. For after a
 * revoke: it ended the grant for all of them. Nobody had it just before, so
 * whoever is found now got in without the account's lock (a sign-in, or a
 * connect whose save outlasted it). Two statements on their own, not a batch:
 * with several people's rows to write there is no one person to lock first, and
 * so neither holds a row while it waits for one of the other table.
 */
export async function markGoogleAccountEnded(providerAccountId: string): Promise<void> {
  await run(
    db
      .update(connections)
      .set({ ...NO_GRANT, updatedAt: new Date() })
      .where(
        and(
          eq(connections.provider, GOOGLE),
          eq(connections.providerAccountId, providerAccountId),
          eq(connections.status, 'active'),
        ),
      ),
  )
  await run(
    db
      .update(accounts)
      .set(NO_SIGN_IN_GRANT)
      .where(
        and(
          eq(accounts.provider, GOOGLE),
          eq(accounts.providerAccountId, providerAccountId),
          // An empty one is a calendar that was disconnected, and stays so.
          ne(accounts.refresh_token, ''),
        ),
      ),
  )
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
