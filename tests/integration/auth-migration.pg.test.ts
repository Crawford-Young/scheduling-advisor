import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The move to the new sign-in engine (cybond-specs#63): people, calendars and
// connected apps from before migration 0066 are still there after it. Each
// case writes them, takes the schema back to before 0066, and sends the
// migration's own statements as the neon-http migrator sends them.

vi.mock('server-only', () => ({}))

import { eq, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import pino from 'pino'
import { db } from '@/db'
import { accounts, authSessions, events, oauthClients, sessions, users } from '@/db/schema'
import { encryptToken } from '@/lib/token-crypto'
import { createAuthEngine, type AuthEngine } from '@/server/auth/engine'
import { createAuthPool } from '@/server/auth/pool'
import { getConnection } from '@/server/connections/store'
import { pkceChallengeOf, randomToken } from '@/server/oauth/crypto'
import { upsertGrant } from '@/server/oauth/store'
import {
  exchangeCode,
  issueAuthorizationCode,
  refreshTokens,
  verifyAccessToken,
  type IssuedTokens,
} from '@/server/oauth/tokens'
import { getCalendarConnection } from '@/server/queries/google-calendar-connection'
import { resetDatabase } from '../e2e/support/database'
import { E2E_PG_URL } from '../e2e/support/e2e-config'
import { Browser, signInWithGoogle, type GooglePerson } from './support/google-sign-in'
import { migrationStatements, runStatements } from './support/migrations'

const STATEMENTS = [
  ...migrationStatements('0066_auth_engine'),
  // What later migrations add to the table made here, or point at it with: the
  // code under test names those columns.
  ...['0067_mfa', '0068_mfa_reset', '0069_sign_in_codes']
    .flatMap(migrationStatements)
    .filter((line) => /^ALTER TABLE .*"auth_sessions"/.test(line)),
]
const BEFORE_0066 = [
  'DROP TABLE auth_sessions CASCADE',
  'ALTER TABLE accounts DROP COLUMN id, DROP COLUMN created_at, DROP COLUMN updated_at',
  'ALTER TABLE users DROP COLUMN email_is_verified, DROP COLUMN updated_at',
]

const SIGN_IN_ONLY = '93000000-0000-4000-8000-000000000661'
const WITH_CALENDAR = '93000000-0000-4000-8000-000000000662'
const IDENTITY_SCOPE = 'openid email profile'
const CALENDAR_SCOPE = `${IDENTITY_SCOPE} https://www.googleapis.com/auth/calendar.events.owned`
const OLD_COOKIE = 'old-auth-js-session-token'
const FAR = new Date('2100-01-01T00:00:00Z')
const CLIENT = 'dcr_engine-move'
const REDIRECT_URI = 'https://client.example.test/cb'
const RESOURCE = 'https://cybond.example.test/api/mcp'

const people: Readonly<Record<string, GooglePerson>> = {
  [SIGN_IN_ONLY]: { sub: 'google-661', email: 'ada@example.test', email_verified: true },
  [WITH_CALENDAR]: { sub: 'google-662', email: 'grace@example.test', email_verified: true },
}

let pool: Pool
let engine: AuthEngine

beforeAll(async () => {
  await resetDatabase()
  pool = createAuthPool(E2E_PG_URL!)
  engine = createAuthEngine(pool, pino({ level: 'silent' }))
})

afterAll(async () => {
  await pool.end()
})

/** Someone the engine before this one signed up, with an event and a session still open. */
async function personBefore(
  id: string,
  signIn: Partial<typeof accounts.$inferInsert>,
): Promise<void> {
  const { sub, email } = people[id]!
  await db.insert(users).values({
    id,
    email,
    name: 'Before',
    username: `before_${id.slice(-3)}`,
    plan: 'comped',
  })
  await db.insert(accounts).values({
    userId: id,
    type: 'oidc',
    provider: 'google',
    providerAccountId: sub,
    scope: IDENTITY_SCOPE,
    access_token: encryptToken('access'),
    ...signIn,
  })
  await db
    .insert(sessions)
    .values({ sessionToken: `${OLD_COOKIE}-${id}`, userId: id, expires: FAR })
  await db.insert(events).values({
    userId: id,
    title: 'Kept',
    startAt: new Date('2027-01-11T09:00:00Z'),
    endAt: new Date('2027-01-11T10:00:00Z'),
  })
}

async function connectedApp(userId: string): Promise<IssuedTokens> {
  await db
    .insert(oauthClients)
    .values({ id: CLIENT, clientName: 'Client', kind: 'dcr', redirectUris: [REDIRECT_URI] })
  const scopes = ['cybond.read'] as const
  const grantId = await upsertGrant({
    userId,
    clientId: CLIENT,
    clientName: 'Client',
    redirectHost: 'client.example.test',
    scopes,
  })
  const codeVerifier = randomToken()
  const code = await issueAuthorizationCode({
    grantId,
    clientId: CLIENT,
    redirectUri: REDIRECT_URI,
    codeChallenge: pkceChallengeOf(codeVerifier),
    resource: RESOURCE,
    scopes,
  })
  const issued = await exchangeCode({
    code,
    codeVerifier,
    clientId: CLIENT,
    redirectUri: REDIRECT_URI,
    resource: RESOURCE,
  })
  if (!issued.ok) throw new Error(issued.error)
  return issued.tokens
}

let app: IssuedTokens

beforeEach(async () => {
  await db.delete(users)
  await db.delete(oauthClients)
  await personBefore(SIGN_IN_ONLY, {})
  await personBefore(WITH_CALENDAR, {
    scope: CALENDAR_SCOPE,
    refresh_token: encryptToken('refresh'),
  })
  app = await connectedApp(WITH_CALENDAR)
  await runStatements(BEFORE_0066)
  await runStatements(STATEMENTS)
})

describe('migration 0066', () => {
  it('gives every sign-in its own id and vouches for nobody’s address', async () => {
    const ids = (await db.select({ id: accounts.id }).from(accounts)).map(({ id }) => id)
    expect(new Set(ids).size).toBe(2)
    const verified = await db.select({ verified: users.emailIsVerified }).from(users)
    expect(verified).toEqual([{ verified: false }, { verified: false }])
  })

  it.each([
    ['with no calendar connected', SIGN_IN_ONLY, 'not_connected'],
    ['with a calendar connected', WITH_CALENDAR, 'connected'],
  ] as const)('keeps the account of someone %s', async (_, id, calendar) => {
    const browser = new Browser()
    const answer = await signInWithGoogle(engine, people[id]!, browser)
    expect(answer.headers.get('location')).toBe('/calendar')

    const { session } = await engine.readSession(browser.headers())
    expect(session?.user).toMatchObject({ id, name: 'Before', emailVerified: true })
    const [user] = await db.select().from(users).where(eq(users.id, id))
    expect(user?.username).toBe(`before_${id.slice(-3)}`)
    expect(await db.select().from(users)).toHaveLength(2)
    expect(await db.select().from(accounts)).toHaveLength(2)
    expect(await db.select().from(events).where(eq(events.userId, id))).toHaveLength(1)
    expect(await getCalendarConnection(id)).toBe(calendar)
  })

  it('leaves the calendar’s own grant readable after the person signs in again', async () => {
    await signInWithGoogle(engine, people[WITH_CALENDAR]!)
    const connection = await getConnection(WITH_CALENDAR, 'google')
    expect(connection).toMatchObject({ status: 'active', providerAccountId: 'google-662' })
  })

  it('opens nothing for a cookie of the engine before it', async () => {
    const value = `${OLD_COOKIE}-${SIGN_IN_ONLY}`
    for (const name of ['authjs.session-token', 'cybond.session_token']) {
      const headers = new Headers({ cookie: `${name}=${value}` })
      expect((await engine.readSession(headers)).session).toBeNull()
    }
    expect(await db.select().from(authSessions)).toEqual([])
  })

  it('keeps a connected app working, and it outlives the person’s sign-out', async () => {
    const browser = new Browser()
    await signInWithGoogle(engine, people[WITH_CALENDAR]!, browser)
    await engine.signOut(browser.headers())

    const access = await verifyAccessToken(app.accessToken, RESOURCE)
    expect(access?.userId).toBe(WITH_CALENDAR)
    const renewed = await refreshTokens({
      refreshToken: app.refreshToken,
      clientId: CLIENT,
      scopes: null,
      resource: RESOURCE,
    })
    expect(renewed.ok).toBe(true)
  })

  it('leaves the columns the engine before it reads', async () => {
    const { rows } = await db.execute(sql`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE (table_name, column_name) IN
        (('users', 'email_verified'), ('accounts', 'refresh_token'), ('accounts', 'session_state'),
         ('sessions', 'session_token'), ('verification_tokens', 'token'))`)
    expect(rows).toHaveLength(5)
  })
})
