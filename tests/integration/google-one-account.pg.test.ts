import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// One Google account per person at sign-in (docs/agents/auth-and-google.md):
// Auth.js's own login step (`handleLoginOrRegister`, run on every Google
// callback) drives the app's adapter (`authAdapter`) on a real Postgres. A
// person signed in with one Google account who comes back from Google with
// another, from /login or from the calendar connect, gets no second account
// row, and two links landing at once leave one. The first link after sign-up,
// signing in again with the same account and the token sync keep working.

vi.mock('server-only', () => ({}))

import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { and, eq, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { accounts, sessions, users } from '@/db/schema'
import { BASE_SIGNIN_SCOPE, CALENDAR_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import { syncGoogleAccount } from '@/lib/google-account-sync'
import { decryptToken, encryptToken } from '@/lib/token-crypto'
import { authAdapter } from '@/server/auth-adapter'
import { resetDatabase } from '../e2e/support/database'
import { restoreFetch } from './support/race'

interface LoginResult {
  readonly user: { readonly id: string }
  readonly isNewUser?: boolean
}

type HandleLoginOrRegister = (
  sessionToken: string | undefined,
  profile: Record<string, unknown>,
  account: Record<string, unknown>,
  options: Record<string, unknown>,
) => Promise<LoginResult>

/**
 * Auth.js's login step, from the @auth/core next-auth runs on. The package
 * does not export it, so it is loaded by file.
 */
async function loadLoginStep(): Promise<HandleLoginOrRegister> {
  const fromRepo = createRequire(import.meta.url)
  const fromNextAuth = createRequire(fromRepo.resolve('next-auth'))
  const core = dirname(fromNextAuth.resolve('@auth/core'))
  const file = join(core, 'lib', 'actions', 'callback', 'handle-login.js')
  const mod = (await import(pathToFileURL(file).href)) as {
    handleLoginOrRegister: HandleLoginOrRegister
  }
  return mod.handleLoginOrRegister
}

const OWNER = '11000000-0000-4000-8000-000000000001'
const OWNER_GOOGLE = 'google-owner-1'
const NO_GOOGLE = '11000000-0000-4000-8000-000000000002'
const RACER = '11000000-0000-4000-8000-000000000003'
const IN_FLIGHT = '11000000-0000-4000-8000-000000000004'
const OTHER_GOOGLE = 'google-other-2'
const THIRD_GOOGLE = 'google-third-3'
const SESSION_SECONDS = 3600
const TOKEN_SECONDS = 3600
const MS_PER_SECOND = 1000
const IN_FLIGHT_SECONDS = 1
const POLL_MS = 20
const POLL_ATTEMPTS = 100
/** The link's own lock on the person's users row, as the shim receives it. */
const USER_ROW_LOCK = 'select "id" from "users"%for no key update'

const handleLoginOrRegister = await loadLoginStep()

/** The options Auth.js's callback hands its login step: database sessions, the app's adapter. */
function loginOptions(): Record<string, unknown> {
  return {
    adapter: authAdapter,
    events: {},
    jwt: {},
    cookies: {},
    // Auth.js's default account mapping keeps the token response's fields.
    provider: { account: (tokens: Record<string, unknown>) => ({ ...tokens }) },
    session: {
      strategy: 'database',
      maxAge: SESSION_SECONDS,
      generateSessionToken: () => randomUUID(),
    },
  }
}

function profileOf(googleId: string): Record<string, unknown> {
  return { id: googleId, name: `Person ${googleId}`, email: `${googleId}@example.test` }
}

/** What Google's token response becomes: a base sign-in, or the calendar connect's consent. */
function googleAccount(googleId: string, scope: string): Record<string, unknown> {
  return {
    provider: 'google',
    type: 'oidc',
    providerAccountId: googleId,
    access_token: `access-${googleId}`,
    ...(scope === CALENDAR_CONNECT_SCOPE ? { refresh_token: `refresh-${googleId}` } : {}),
    expires_at: Math.floor(Date.now() / MS_PER_SECOND) + TOKEN_SECONDS,
    token_type: 'bearer',
    scope,
    id_token: `id-token-${googleId}`,
  }
}

async function seedUser(id: string): Promise<void> {
  await db.insert(users).values({ id, name: 'Owner', email: `${id}@example.test` })
}

async function signIn(userId: string): Promise<string> {
  const sessionToken = randomUUID()
  await db.insert(sessions).values({
    sessionToken,
    userId,
    expires: new Date(Date.now() + SESSION_SECONDS * MS_PER_SECOND),
  })
  return sessionToken
}

/** Every Google account row the person has, in a stable order. */
async function googleRows(userId: string) {
  return db
    .select()
    .from(accounts)
    .where(and(eq(accounts.userId, userId), eq(accounts.provider, 'google')))
    .orderBy(accounts.providerAccountId)
}

async function accountRow(googleId: string) {
  return db.select().from(accounts).where(eq(accounts.providerAccountId, googleId))
}

/**
 * Answers once another connection's activity matches `condition`; throws
 * `never` when none does in time, so a race that was not played fails.
 */
async function untilActivity(condition: SQL, never: string): Promise<void> {
  for (let attempt = 0; attempt < POLL_ATTEMPTS; attempt += 1) {
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where pid <> pg_backend_pid() and ${condition}`,
    )
    if (rows.length > 0) return
    await db.execute(sql`select pg_stat_clear_snapshot()`)
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  throw new Error(never)
}

beforeAll(async () => {
  await resetDatabase()
  await seedUser(OWNER)
  await db.insert(accounts).values({
    userId: OWNER,
    type: 'oidc',
    provider: 'google',
    providerAccountId: OWNER_GOOGLE,
    access_token: encryptToken('owner-access'),
    refresh_token: encryptToken('owner-refresh'),
    expires_at: 1_900_000_000,
    scope: CALENDAR_CONNECT_SCOPE,
  })
})

afterEach(() => {
  restoreFetch()
})

describe('a signed-in person keeps one Google account', () => {
  it('signing in from /login with another Google account stores no second account', async () => {
    const before = await googleRows(OWNER)
    const sessionToken = await signIn(OWNER)

    await expect(
      handleLoginOrRegister(
        sessionToken,
        profileOf(OTHER_GOOGLE),
        googleAccount(OTHER_GOOGLE, BASE_SIGNIN_SCOPE),
        loginOptions(),
      ),
    ).rejects.toMatchObject({ name: 'OneGoogleAccountError', refusal: 'sign-in' })

    expect(await googleRows(OWNER)).toEqual(before)
    expect(await accountRow(OTHER_GOOGLE)).toEqual([])
  })

  it('connecting a calendar with another Google account writes nothing', async () => {
    const before = await googleRows(OWNER)
    const sessionToken = await signIn(OWNER)

    await expect(
      handleLoginOrRegister(
        sessionToken,
        profileOf(THIRD_GOOGLE),
        googleAccount(THIRD_GOOGLE, CALENDAR_CONNECT_SCOPE),
        loginOptions(),
      ),
    ).rejects.toMatchObject({ name: 'OneGoogleAccountError', refusal: 'connect' })

    // The person's own row keeps its tokens and scope; no row for the other account.
    expect(await googleRows(OWNER)).toEqual(before)
    expect(await accountRow(THIRD_GOOGLE)).toEqual([])
  })

  it('signing in again with the same Google account keeps the one row', async () => {
    const before = await googleRows(OWNER)
    const sessionToken = await signIn(OWNER)
    const account = googleAccount(OWNER_GOOGLE, BASE_SIGNIN_SCOPE)

    const signedIn = await handleLoginOrRegister(
      sessionToken,
      profileOf(OWNER_GOOGLE),
      account,
      loginOptions(),
    )
    const signedOut = await handleLoginOrRegister(
      undefined,
      profileOf(OWNER_GOOGLE),
      account,
      loginOptions(),
    )

    expect(signedIn.user.id).toBe(OWNER)
    expect(signedOut.user.id).toBe(OWNER)
    expect(await googleRows(OWNER)).toEqual(before)
  })

  it('the token sync still writes the person’s own row', async () => {
    const [before] = await accountRow(OWNER_GOOGLE)

    await syncGoogleAccount({
      provider: 'google',
      type: 'oidc',
      providerAccountId: OWNER_GOOGLE,
      access_token: 'owner-access-2',
      scope: BASE_SIGNIN_SCOPE,
    })

    const [after] = await accountRow(OWNER_GOOGLE)
    expect(decryptToken(after!.access_token!)).toBe('owner-access-2')
    expect(after!.refresh_token).toBe(before!.refresh_token)
    expect(after!.scope).toBe(before!.scope)
  })
})

describe('the first Google account is linked', () => {
  it('a new person’s first link right after sign-up is stored, tokens encrypted', async () => {
    const googleId = 'google-new-person'

    const result = await handleLoginOrRegister(
      undefined,
      profileOf(googleId),
      googleAccount(googleId, BASE_SIGNIN_SCOPE),
      loginOptions(),
    )

    expect(result.isNewUser).toBe(true)
    const rows = await googleRows(result.user.id)
    expect(rows.map((row) => row.providerAccountId)).toEqual([googleId])
    expect(rows[0]!.access_token).not.toBe(`access-${googleId}`)
    expect(decryptToken(rows[0]!.access_token!)).toBe(`access-${googleId}`)
  })

  it('a signed-in person with no Google account yet gets the one they sign in with', async () => {
    await seedUser(NO_GOOGLE)
    const sessionToken = await signIn(NO_GOOGLE)

    const result = await handleLoginOrRegister(
      sessionToken,
      profileOf('google-first-link'),
      googleAccount('google-first-link', CALENDAR_CONNECT_SCOPE),
      loginOptions(),
    )

    expect(result.user.id).toBe(NO_GOOGLE)
    const rows = await googleRows(NO_GOOGLE)
    expect(rows.map((row) => row.providerAccountId)).toEqual(['google-first-link'])
    expect(decryptToken(rows[0]!.refresh_token!)).toBe('refresh-google-first-link')
  })
})

describe('two links at once', () => {
  it('two Google accounts linked to one person at the same moment leave one', async () => {
    await seedUser(RACER)
    const [first, second] = await Promise.all([signIn(RACER), signIn(RACER)])

    const results = await Promise.allSettled([
      handleLoginOrRegister(
        first,
        profileOf('google-racer-a'),
        googleAccount('google-racer-a', BASE_SIGNIN_SCOPE),
        loginOptions(),
      ),
      handleLoginOrRegister(
        second,
        profileOf('google-racer-b'),
        googleAccount('google-racer-b', BASE_SIGNIN_SCOPE),
        loginOptions(),
      ),
    ])

    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(await googleRows(RACER)).toHaveLength(1)
  })

  // A link still in flight when another starts: its users row lock and its
  // account row are held open, uncommitted, in a batch that sleeps. The second
  // link must wait on the person's row, then see the first account and refuse.
  // A link that takes no lock (a bare NOT EXISTS insert) never waits, and its
  // insert cannot see the uncommitted row, so it fails here.
  it('a link started while another is in flight waits for it, then refuses', async () => {
    await seedUser(IN_FLIGHT)
    const sessionToken = await signIn(IN_FLIGHT)
    const inFlight = db.batch([
      db.select({ id: users.id }).from(users).where(eq(users.id, IN_FLIGHT)).for('no key update'),
      db.insert(accounts).values({
        userId: IN_FLIGHT,
        type: 'oidc',
        provider: 'google',
        providerAccountId: 'google-in-flight-a',
      }),
      db.execute(sql`select pg_sleep(${IN_FLIGHT_SECONDS})`),
    ])
    await untilActivity(
      sql`query like 'select pg_sleep(%'`,
      'the in-flight link never reached its sleep',
    )

    const linking = handleLoginOrRegister(
      sessionToken,
      profileOf('google-in-flight-b'),
      googleAccount('google-in-flight-b', BASE_SIGNIN_SCOPE),
      loginOptions(),
    )
    const settled = linking.then(
      () => 'linked',
      () => 'refused',
    )
    await untilActivity(
      sql`wait_event_type = 'Lock' and ltrim(query) like ${USER_ROW_LOCK}`,
      'the second link never waited on the in-flight one',
    )
    await inFlight

    expect(await settled).toBe('refused')
    const rows = await googleRows(IN_FLIGHT)
    expect(rows.map((row) => row.providerAccountId)).toEqual(['google-in-flight-a'])
  })
})
