import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The sign-in engine (cybond-specs#63) on a real Postgres, over its own
// node-postgres Pool, exactly as the app builds it. Google's token endpoint is
// the one thing answered by the suite (support/google-sign-in.ts).

vi.mock('server-only', () => ({}))
// Before the imports below, which read it once.
vi.hoisted(() => {
  process.env.COMPED_EMAILS = 'comped@example.test'
})

import { randomUUID } from 'node:crypto'
import { DrizzleAdapter } from '@auth/drizzle-adapter'
import { sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import pino from 'pino'
import { db } from '@/db'
import { accounts, authSessions, passkeys, sessions, users, verificationTokens } from '@/db/schema'
import { createAuthEngine, type AuthEngine } from '@/server/auth/engine'
import { createAuthPool } from '@/server/auth/pool'
import { resetDatabase } from '../e2e/support/database'
import { E2E_PG_URL } from '../e2e/support/e2e-config'
import {
  Browser,
  returnFromGoogle,
  signInWithGoogle,
  type GooglePerson,
} from './support/google-sign-in'

const OWNER = '93000000-0000-4000-8000-000000000641'
const DAY_MS = 86_400_000
const SESSION_DAYS = 30
const SESSION_COOKIE = 'cybond.session_token'

const ada: GooglePerson = {
  sub: 'google-ada',
  email: 'Ada@Example.test',
  email_verified: true,
  name: 'Ada Example',
  picture: 'https://example.test/ada.png',
}

const lines: string[] = []
const log = pino({ level: 'debug' }, { write: (line: string) => void lines.push(line) })

let pool: Pool
let engine: AuthEngine

beforeAll(async () => {
  await resetDatabase()
  pool = createAuthPool(E2E_PG_URL!)
  engine = createAuthEngine(pool, log)
})

afterAll(async () => {
  await pool.end()
})

beforeEach(async () => {
  lines.length = 0
  await db.delete(users)
})

const readUsers = () => db.select().from(users)
const readAccounts = () => db.select().from(accounts)
const readSessions = () => db.select().from(authSessions)
const landing = (answer: Response) => answer.headers.get('location')

/** Someone from before this engine: signed up through the old one, address as Google wrote it. */
async function existingUser(fields: Partial<typeof users.$inferInsert> = {}): Promise<void> {
  await db.insert(users).values({ id: OWNER, email: 'Ada@Example.test', name: 'Ada', ...fields })
  await db.insert(accounts).values({
    userId: OWNER,
    type: 'oidc',
    provider: 'google',
    providerAccountId: ada.sub,
    access_token: 'v1:kept',
    refresh_token: 'v1:kept-too',
  })
}

describe('a new person', () => {
  it('gets an account, a username, a sign-in and a session, and lands where they were going', async () => {
    const browser = new Browser()
    const answer = await signInWithGoogle(engine, ada, browser)

    expect(landing(answer)).toBe('/calendar')
    const [user, ...others] = await readUsers()
    expect(others).toEqual([])
    expect(user).toMatchObject({
      email: 'ada@example.test',
      name: 'Ada Example',
      image: 'https://example.test/ada.png',
      emailIsVerified: true,
      plan: null,
    })
    expect(user?.username).toMatch(/^[a-z0-9_]+$/)

    const { session } = await engine.readSession(browser.headers())
    const [row] = await readSessions()
    expect(session).toEqual({
      id: row?.id,
      startedAt: row?.createdAt,
      mfaPassedAt: null,
      emailPassedAt: null,
      byEmailCode: false,
      user: {
        id: user?.id,
        name: 'Ada Example',
        email: 'ada@example.test',
        emailVerified: true,
        image: 'https://example.test/ada.png',
        plan: null,
      },
    })
  })

  it("keeps none of Google's tokens, and no address or browser of the visitor", async () => {
    await signInWithGoogle(engine, ada)
    const [account] = await readAccounts()
    expect(account).toMatchObject({
      type: 'oidc',
      provider: 'google',
      providerAccountId: 'google-ada',
      access_token: null,
      refresh_token: null,
      id_token: null,
      expires_at: null,
    })
    const [session] = await readSessions()
    expect(Object.keys(session ?? {}).sort()).toEqual(
      [
        'byEmailCode',
        'createdAt',
        'deviceLabel',
        'emailPassedAt',
        'expiresAt',
        'id',
        'mfaPassedAt',
        'token',
        'updatedAt',
        'userId',
      ].sort(),
    )
    expect(session).toMatchObject({ mfaPassedAt: null })
    const lifetime = (session?.expiresAt.getTime() ?? 0) - Date.now()
    expect(Math.round(lifetime / DAY_MS)).toBe(SESSION_DAYS)
  })

  it('has no name, not an empty one, when Google sends none', async () => {
    const browser = new Browser()
    await signInWithGoogle(engine, { ...ada, name: undefined }, browser)
    expect((await readUsers())[0]?.name).toBeNull()
    expect((await engine.readSession(browser.headers())).session?.user.name).toBeNull()
  })

  it('is refused while Google has not verified the address', async () => {
    const answer = await signInWithGoogle(engine, { ...ada, email_verified: false })
    expect(landing(answer)).toContain('/login?error=email_not_verified')
    expect(await readUsers()).toEqual([])
    expect(await readSessions()).toEqual([])
  })

  it('is refused when another account holds the address, in any letter case', async () => {
    await existingUser()
    for (const email of ['ada@example.test', 'ADA@example.test']) {
      const answer = await signInWithGoogle(engine, { ...ada, sub: 'google-other', email })
      expect(landing(answer)).toContain('/login?error=account_not_linked')
    }
    expect(await readUsers()).toHaveLength(1)
    expect(await readAccounts()).toHaveLength(1)
    expect(await readSessions()).toEqual([])
  })

  it('is comped when the verified address is on the list', async () => {
    await signInWithGoogle(engine, { ...ada, email: 'comped@example.test' })
    expect((await readUsers())[0]?.plan).toBe('comped')
  })
})

// The way back (docs/agents/auth-and-google.md): Auth.js's own adapter, over the
// tables as they are now. While both of these hold, putting the previous
// release back loses nobody and needs no change to the database.
describe('the engine before this one', () => {
  const previous = DrizzleAdapter(db, {
    usersTable: users,
    accountsTable: accounts,
    sessionsTable: sessions,
    verificationTokensTable: verificationTokens,
  })

  it('signs in someone whose account was made here', async () => {
    await signInWithGoogle(engine, ada)
    const user = await previous.getUserByAccount!({
      provider: 'google',
      providerAccountId: ada.sub,
    })
    expect(user).toMatchObject({ email: 'ada@example.test', name: 'Ada Example' })
    const sessionToken = 'previous-session'
    await previous.createSession!({
      sessionToken,
      userId: user!.id,
      expires: new Date(Date.now() + DAY_MS),
    })
    expect((await previous.getSessionAndUser!(sessionToken))?.user.id).toBe(user!.id)
  })

  it('makes accounts that sign in here', async () => {
    const made = await previous.createUser!({
      id: OWNER,
      email: 'Ada@Example.test',
      emailVerified: null,
      name: 'Ada',
    })
    await previous.linkAccount!({
      userId: made.id,
      type: 'oidc',
      provider: 'google',
      providerAccountId: ada.sub,
    })
    const browser = new Browser()
    expect(landing(await signInWithGoogle(engine, ada, browser))).toBe('/calendar')
    expect((await engine.readSession(browser.headers())).session?.user.id).toBe(made.id)
    expect(await readUsers()).toHaveLength(1)
  })
})

describe('a failure part of the way through a new account', () => {
  it('leaves nothing behind, and the same sign-in then works', async () => {
    await db.execute(
      sql.raw(`CREATE FUNCTION refuse_account() RETURNS trigger LANGUAGE plpgsql AS
        $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`),
    )
    await db.execute(
      sql.raw(`CREATE TRIGGER refuse_account BEFORE INSERT ON accounts
        FOR EACH ROW EXECUTE FUNCTION refuse_account()`),
    )
    const browser = new Browser()
    try {
      const answer = await signInWithGoogle(engine, ada, browser)
      expect(landing(answer)).toContain('/login?error=')
      expect(await readUsers()).toEqual([])
      expect(await readAccounts()).toEqual([])
      expect(await readSessions()).toEqual([])
    } finally {
      await db.execute(sql.raw('DROP TRIGGER refuse_account ON accounts'))
      await db.execute(sql.raw('DROP FUNCTION refuse_account'))
    }

    expect(landing(await signInWithGoogle(engine, ada, browser))).toBe('/calendar')
    expect(await readUsers()).toHaveLength(1)
    expect(await readAccounts()).toHaveLength(1)
    // The failed statement held an address and a name: neither may reach the log.
    expect(lines.join('')).not.toMatch(/ada@example|Ada Example/i)
  })
})

describe('someone who already has an account', () => {
  it('signs in to it, and keeps their stored tokens, name and picture', async () => {
    await existingUser()
    const before = await readAccounts()
    const browser = new Browser()
    expect(landing(await signInWithGoogle(engine, ada, browser))).toBe('/calendar')
    expect((await engine.readSession(browser.headers())).session?.user.id).toBe(OWNER)
    expect(await readUsers()).toHaveLength(1)
    expect((await readUsers())[0]).toMatchObject({ name: 'Ada', email: 'Ada@Example.test' })
    expect(await readAccounts()).toEqual(before)
  })

  it('has the address marked verified once Google vouches for it', async () => {
    await existingUser()
    await signInWithGoogle(engine, ada)
    expect((await readUsers())[0]?.emailIsVerified).toBe(true)
  })

  it.each([
    ['Google has not verified it', { ...ada, email_verified: false }],
    ['Google now holds another address', { ...ada, email: 'new@example.test' }],
  ])('still signs in, with the address unverified, when %s', async (_, person) => {
    await existingUser({ email: 'comped@example.test' })
    expect(landing(await signInWithGoogle(engine, person))).toBe('/calendar')
    expect((await readUsers())[0]).toMatchObject({
      email: 'comped@example.test',
      emailIsVerified: false,
      plan: null,
    })
  })

  it('gets nothing from a second Google account signed in while they are', async () => {
    await existingUser()
    const browser = new Browser()
    await signInWithGoogle(engine, ada, browser)
    const other = { ...ada, sub: 'google-other', email: 'other@example.test' }
    await signInWithGoogle(engine, other, browser)

    const now = (await engine.readSession(browser.headers())).session?.user.id
    expect(now).not.toBe(OWNER)
    const signIns = (await readAccounts()).map((row) => [row.providerAccountId, row.userId])
    expect(signIns).toHaveLength(2)
    expect(signIns).toEqual(
      expect.arrayContaining([
        [ada.sub, OWNER],
        [other.sub, now],
      ]),
    )
  })

  it('is comped at the next sign-in after the address is listed', async () => {
    await existingUser({ email: 'comped@example.test' })
    await signInWithGoogle(engine, { ...ada, email: 'comped@example.test' })
    expect((await readUsers())[0]?.plan).toBe('comped')
  })
})

describe('the answer from Google', () => {
  it('is refused in a browser that did not start the sign-in', async () => {
    const started = await engine.startGoogleSignIn(new Headers(), {
      returnTo: '/calendar',
      errorTo: '/login',
    })
    const state = new URL(started.url).searchParams.get('state') ?? ''
    const query = new URLSearchParams({ code: 'code', state })
    const answer = await returnFromGoogle(engine, new Browser(), query, ada)
    expect(landing(answer)).toContain('/login?error=')
    expect(await readUsers()).toEqual([])
  })

  it('goes back to the login page, keeping its own query, when the person said no', async () => {
    const browser = new Browser()
    const started = await engine.startGoogleSignIn(new Headers(), {
      returnTo: '/goals',
      errorTo: '/login?callbackUrl=%2Fgoals',
    })
    browser.take(started.setCookies)
    const state = new URL(started.url).searchParams.get('state') ?? ''
    const query = new URLSearchParams({ error: 'access_denied', state })
    const answer = await returnFromGoogle(engine, browser, query, ada)
    const landed = new URL(landing(answer) ?? '', 'http://localhost:3000')
    expect(landed.pathname).toBe('/login')
    expect(landed.searchParams.get('callbackUrl')).toBe('/goals')
    expect(landed.searchParams.get('error')).toBe('access_denied')
  })

  it('is asked for the name, address and picture only, never for a calendar', async () => {
    const { url } = await engine.startGoogleSignIn(new Headers(), {
      returnTo: '/',
      errorTo: '/login',
    })
    const asked = new URL(url)
    expect(asked.origin + asked.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(asked.searchParams.get('scope')).toBe('openid email profile')
    expect(asked.searchParams.get('include_granted_scopes')).not.toBe('true')
    expect(asked.searchParams.get('code_challenge_method')).toBe('S256')
    expect(asked.searchParams.get('redirect_uri')).toBe(
      'http://localhost:3000/api/auth/callback/google',
    )
  })
})

describe('a session', () => {
  async function signedIn(): Promise<Browser> {
    const browser = new Browser()
    await signInWithGoogle(engine, ada, browser)
    return browser
  }

  it('is nobody without a cookie, and with one that was altered', async () => {
    expect((await engine.readSession(new Headers())).session).toBeNull()
    const browser = await signedIn()
    const value = browser.cookies.get(SESSION_COOKIE) ?? ''
    // Never the character that is there already, or nothing is altered.
    const other = value.startsWith('x') ? 'y' : 'x'
    browser.cookies.set(SESSION_COOKIE, `${other}${value.slice(1)}`)
    expect((await engine.readSession(browser.headers())).session).toBeNull()
  })

  it('ends on the server at sign-out, for a copy of the cookie too', async () => {
    const browser = await signedIn()
    const copy = browser.headers()
    browser.take(await engine.signOut(browser.headers()))
    expect(browser.cookies.has(SESSION_COOKIE)).toBe(false)
    expect(await readSessions()).toEqual([])
    expect((await engine.readSession(copy)).session).toBeNull()
  })

  it('ends on its date', async () => {
    const browser = await signedIn()
    await db.update(authSessions).set({ expiresAt: new Date(Date.now() - 1000) })
    expect((await engine.readSession(browser.headers())).session).toBeNull()
  })

  it('is extended once a day, and only by a read that asks for it', async () => {
    const browser = await signedIn()
    const almostOver = new Date(Date.now() + DAY_MS)
    await db.update(authSessions).set({ expiresAt: almostOver })

    const plain = await engine.readSession(browser.headers())
    expect(plain.setCookies).toEqual([])
    expect((await readSessions())[0]?.expiresAt).toEqual(almostOver)

    const refreshed = await engine.readSession(browser.headers(), { refresh: true })
    expect(refreshed.setCookies.join()).toContain(SESSION_COOKIE)
    expect((await readSessions())[0]?.expiresAt.getTime()).toBeGreaterThan(almostOver.getTime())

    const again = await engine.readSession(browser.headers(), { refresh: true })
    expect(again.setCookies).toEqual([])
  })

  it('goes with the account', async () => {
    const browser = await signedIn()
    await db.delete(users)
    expect(await readSessions()).toEqual([])
    expect((await engine.readSession(browser.headers())).session).toBeNull()
  })
})

describe('signing in again', () => {
  it('ends the session this browser held, and leaves the other devices', async () => {
    const [here, there] = [new Browser(), new Browser()]
    await signInWithGoogle(engine, ada, here)
    await signInWithGoogle(engine, ada, there)
    const [first] = await readSessions()
    await signInWithGoogle(engine, ada, here)
    const left = await readSessions()
    expect(left).toHaveLength(2)
    expect(left.map(({ id }) => id)).not.toContain(first!.id)
    expect((await engine.readSession(here.headers())).session).not.toBeNull()
    expect((await engine.readSession(there.headers())).session).not.toBeNull()
  })

  it('ends it for someone else’s sign-in in the same browser too', async () => {
    const browser = new Browser()
    await signInWithGoogle(engine, ada, browser)
    await signInWithGoogle(
      engine,
      { ...ada, sub: 'google-eve', email: 'eve@example.test' },
      browser,
    )
    expect(await readSessions()).toHaveLength(1)
  })
})

describe('a passkey sign-in', () => {
  async function holdPasskey(userId: string): Promise<string> {
    const made = {
      userId,
      credentialId: 'b2Jz',
      publicKey: '',
      counter: 0,
      transports: [],
      name: '',
    }
    const [row] = await db.insert(passkeys).values(made).returning({ id: passkeys.id })
    return row!.id
  }

  it('opens a session with the second step passed, in this browser', async () => {
    await signInWithGoogle(engine, ada)
    const [person] = await readUsers()
    await db.delete(authSessions)

    const browser = new Browser()
    const owner = { userId: person!.id, passkeyId: await holdPasskey(person!.id) }
    browser.take((await engine.openPasskeySession(browser.headers(), owner))!)
    const { session } = await engine.readSession(browser.headers())
    expect(session?.user.id).toBe(person!.id)
    expect(Date.now() - session!.mfaPassedAt!.getTime()).toBeLessThan(DAY_MS)
    expect(session!.id).toBe((await readSessions())[0]!.id)
  })

  it('leaves nothing open when the passkey was removed since its check', async () => {
    await signInWithGoogle(engine, ada)
    const [person] = await readUsers()
    await db.delete(authSessions)
    const passkeyId = await holdPasskey(person!.id)
    await db.delete(passkeys)
    const owner = { userId: person!.id, passkeyId }
    expect(await engine.openPasskeySession(new Headers(), owner)).toBeNull()
    expect(await readSessions()).toEqual([])
  })

  it('opens nothing for an account that is gone', async () => {
    const owner = { userId: OWNER, passkeyId: randomUUID() }
    await expect(engine.openPasskeySession(new Headers(), owner)).rejects.toThrow()
    expect(await readSessions()).toEqual([])
  })

  it('has no address on the engine’s own router', async () => {
    const answer = await engine.handleCallback(
      new Request('http://localhost:3000/api/auth/open-passkey-session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ userId: OWNER }),
      }),
    )
    expect(answer.status).toBe(404)
  })
})

describe('the name of a signed-in device', () => {
  it('is the browser and the system, and none of the rest of what it says', async () => {
    const browser = new Browser(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/141.0.0.0 Safari/537.36',
    )
    await signInWithGoogle(engine, ada, browser)
    expect((await readSessions())[0]).toMatchObject({ deviceLabel: 'Chrome on Windows' })
  })

  it('is left out for a browser it does not know', async () => {
    await signInWithGoogle(engine, ada, new Browser('curl/8.0'))
    expect((await readSessions())[0]).toMatchObject({ deviceLabel: null })
  })
})
