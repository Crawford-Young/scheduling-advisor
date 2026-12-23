import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Adding Google as a sign-in and taking it away (cybond-specs#63), on a real
// Postgres with the real engine. Only Google's token endpoint is pretend.

vi.mock('server-only', () => ({}))
vi.mock('@/server/email/send', () => ({ emailIsOn: vi.fn(() => true) }))

import { eq } from 'drizzle-orm'
import type { Pool } from 'pg'
import pino from 'pino'
import { db } from '@/db'
import { accounts, authSessions, authenticatorApps, mfaResets, users } from '@/db/schema'
import { GOOGLE_CALENDAR_SCOPES } from '@/lib/google-calendar-scopes'
import { createAuthEngine, type AuthEngine } from '@/server/auth/engine'
import {
  googleSignInState,
  linkGoogleAccount,
  unlinkGoogleAccount,
} from '@/server/auth/google-link'
import { createAuthPool } from '@/server/auth/pool'
import { deleteGoogleConnection } from '@/server/connections/store'
import { emailIsOn } from '@/server/email/send'
import { checkEmailCode, issueEmailCode, type EmailCodeFor } from '@/server/mfa/email-code'
import {
  finishReset,
  openResetOf,
  prepareReset,
  RESET_WAIT_HOURS,
  resetNeedsGoogle,
  startReset,
} from '@/server/mfa/reset'
import { resetDatabase } from '../e2e/support/database'
import { E2E_PG_URL } from '../e2e/support/e2e-config'
import {
  Browser,
  returnFromGoogle,
  signInWithGoogle,
  type GooglePerson,
} from './support/google-sign-in'

const ADA = '93000000-0000-4000-8000-000000000951'
const BEN = '93000000-0000-4000-8000-000000000952'
const SECURITY = '/settings/security'
const work: GooglePerson = {
  sub: 'google-work',
  email: 'ada.work@example.test',
  email_verified: true,
  name: 'Another Name',
  picture: 'https://example.test/other.png',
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
beforeEach(async () => {
  vi.mocked(emailIsOn).mockReturnValue(true)
  await db.delete(users)
  await db.insert(users).values([
    { id: ADA, email: 'ada@example.test', name: 'Ada', emailIsVerified: true },
    { id: BEN, email: 'ben@example.test', name: 'Ben', emailIsVerified: true },
  ])
})

const readAccounts = () => db.select().from(accounts)
const readUsers = () => db.select().from(users).orderBy(users.id)
const readSessions = () => db.select().from(authSessions).orderBy(authSessions.id)

async function signedIn(email = 'ada@example.test', browser = new Browser()): Promise<Browser> {
  browser.take((await engine.openEmailSession(browser.headers(), email))!)
  return browser
}

async function leaveForGoogle(browser: Browser): Promise<URLSearchParams> {
  const { url, setCookies } = await engine.startGoogleLink(browser.headers(), SECURITY)
  browser.take(setCookies)
  return new URLSearchParams({ code: 'code', state: new URL(url).searchParams.get('state')! })
}

/** Where Google's answer lands: the page, and the error it carries. */
async function comeBack(browser: Browser, query: URLSearchParams, person = work) {
  const answer = await returnFromGoogle(engine, browser, query, person)
  const { pathname, searchParams } = new URL(
    answer.headers.get('location')!,
    'http://localhost:3000',
  )
  expect(answer.headers.getSetCookie().join()).not.toMatch(/session_token=/)
  return { pathname, error: searchParams.get('error') }
}

const googleRow = (userId: string, more: Partial<typeof accounts.$inferInsert> = {}) =>
  db.insert(accounts).values({
    userId,
    type: 'oidc',
    provider: 'google',
    providerAccountId: 'google-work',
    ...more,
  })

/** The code a reset asks for by email, typed right. */
async function typedCode(purpose: EmailCodeFor['purpose']) {
  const [session] = await readSessions()
  const asked = { userId: ADA, sessionId: session!.id, purpose }
  return (await checkEmailCode(asked, (await issueEmailCode(asked)).code))!
}

/** Ada's reset, started just now, from the session she has open. */
async function openReset(): Promise<void> {
  const id = await prepareReset(ADA, await typedCode('reset-start'), 'cancel-token')
  expect(await startReset(id!)).not.toBeNull()
}

describe('linking', () => {
  it('asks for a sign-in alone, and lets the person pick the account', async () => {
    const { url } = await engine.startGoogleLink((await signedIn()).headers(), SECURITY)
    const { searchParams } = new URL(url)
    expect(searchParams.get('scope')).toBe('openid email profile')
    expect(searchParams.get('prompt')).toBe('select_account')
    expect(searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/auth/callback/google')
  })

  it('adds a Google account with another address, and changes nothing else', async () => {
    const browser = await signedIn()
    const before = [await readUsers(), await readSessions()]
    expect(await comeBack(browser, await leaveForGoogle(browser))).toEqual({
      pathname: SECURITY,
      error: null,
    })
    expect(await readAccounts()).toMatchObject([
      {
        userId: ADA,
        type: 'oidc',
        provider: 'google',
        providerAccountId: 'google-work',
        access_token: null,
        refresh_token: null,
        id_token: null,
        scope: null,
      },
    ])
    expect([await readUsers(), await readSessions()]).toEqual(before)

    const other = new Browser()
    await signInWithGoogle(engine, work, other)
    expect((await engine.readSession(other.headers())).session!.user.id).toBe(ADA)
    expect((await readUsers()).map(({ email }) => email)).toEqual([
      'ada@example.test',
      'ben@example.test',
    ])
  })

  it.each<readonly [string, (browser: Browser) => Promise<unknown>]>([
    ['the session ended here', async (b) => void (await engine.signOut(b.headers()))],
    ['every session ended', () => db.delete(authSessions)],
    ['the session ran out', () => db.update(authSessions).set({ expiresAt: new Date(0) })],
    [
      'a second step waits',
      () => db.insert(authenticatorApps).values({ userId: ADA, secret: 's' }),
    ],
    ['one has to be set up', () => db.update(users).set({ mustSetUpMfa: true })],
    ['the browser lost its session', async (b) => b.cookies.delete('cybond.session_token')],
    [
      'someone else signed in here, while the first session stands elsewhere',
      async (b) => {
        const ben = await signedIn('ben@example.test')
        b.cookies.set('cybond.session_token', ben.cookies.get('cybond.session_token')!)
      },
    ],
  ])('adds nothing when %s on the way', async (_label, change) => {
    const browser = await signedIn()
    const query = await leaveForGoogle(browser)
    await change(browser)
    const sessions = await readSessions()
    expect((await comeBack(browser, query)).error).toBe('unable_to_link_account')
    expect(await readAccounts()).toEqual([])
    expect(await readSessions()).toEqual(sessions)
  })

  it('adds nothing when a reset is finished on the way', async () => {
    const browser = await signedIn()
    await openReset()
    const waited = new Date(Date.now() - (RESET_WAIT_HOURS + 1) * 3_600_000)
    await db.update(mfaResets).set({ startedAt: waited })
    const query = await leaveForGoogle(browser)
    expect(await finishReset(ADA, await typedCode('reset-finish'))).not.toBeNull()
    expect(await readSessions()).toEqual([])
    expect((await comeBack(browser, query)).error).toBe('unable_to_link_account')
    expect(await readAccounts()).toEqual([])
    expect(await readSessions()).toEqual([])
  })

  it('forgets the trip altogether at sign-out', async () => {
    const browser = await signedIn()
    const query = await leaveForGoogle(browser)
    browser.take(await engine.signOut(browser.headers()))
    expect(await comeBack(browser, query)).toEqual({ pathname: '/login', error: 'state_mismatch' })
    expect(await readAccounts()).toEqual([])
  })

  it('adds nothing when the session ends while the answer is being taken', async () => {
    const browser = await signedIn()
    const query = await leaveForGoogle(browser)
    const client = await pool.connect()
    try {
      await client.query('begin')
      await client.query('delete from auth_sessions')
      const answer = comeBack(browser, query)
      await vi.waitFor(async () => {
        const { rowCount } = await client.query('select 1 from pg_locks where not granted')
        expect(rowCount).toBeGreaterThan(0)
      })
      await client.query('commit')
      expect((await answer).error).toBe('unable_to_link_account')
    } finally {
      client.release()
    }
    expect(await readAccounts()).toEqual([])
  })

  it('needs an address Google has verified', async () => {
    const browser = await signedIn()
    const person = { ...work, email_verified: false }
    const { error } = await comeBack(browser, await leaveForGoogle(browser), person)
    expect(error).toBe('email_not_verified')
    expect(await readAccounts()).toEqual([])
  })

  it.each([
    [
      'someone else signs in with it',
      BEN,
      'google-work',
      'account_already_linked_to_different_user',
    ],
    ['the person has another', ADA, 'google-home', 'google_already_linked'],
    ['it is linked already', ADA, 'google-work', 'google_already_linked'],
  ])('is refused when %s, and leaves that row alone', async (_label, userId, sub, code) => {
    const kept = { refresh_token: 'kept', scope: GOOGLE_CALENDAR_SCOPES.join(' ') }
    await googleRow(userId, { providerAccountId: sub, ...kept })
    const before = await readAccounts()
    const browser = await signedIn()
    expect(await comeBack(browser, await leaveForGoogle(browser))).toEqual({
      pathname: SECURITY,
      error: code,
    })
    expect(await readAccounts()).toEqual(before)
  })

  it('adds one of two answers that arrive at once', async () => {
    await signedIn()
    await signedIn('ben@example.test')
    const tokenOf = async (userId: string): Promise<string> =>
      (await readSessions()).find((session) => session.userId === userId)!.token
    const ada = { userId: ADA, sessionToken: await tokenOf(ADA) }
    const ben = { userId: BEN, sessionToken: await tokenOf(BEN) }
    const refusals = await Promise.all([
      linkGoogleAccount({ ...ada, googleId: 'one' }),
      linkGoogleAccount({ ...ada, googleId: 'two' }),
    ])
    expect(refusals.filter((refusal) => refusal === null)).toHaveLength(1)
    expect(await readAccounts()).toHaveLength(1)

    await db.delete(accounts)
    const shared = await Promise.all(
      [ada, ben].map((person) => linkGoogleAccount({ ...person, googleId: 'one' })),
    )
    expect(shared).toContain(null)
    expect(shared).toContain('account_already_linked_to_different_user')
    expect(await readAccounts()).toHaveLength(1)
  })

  it('still never happens on its own at sign-in', async () => {
    const answer = await signInWithGoogle(engine, { ...work, email: 'ada@example.test' })
    expect(answer.headers.get('location')).toContain('error=account_not_linked')
    expect(await readAccounts()).toEqual([])
  })
})

describe('unlinking', () => {
  it('removes this person’s Google sign-in, and nothing else', async () => {
    await signedIn()
    await googleRow(ADA)
    await googleRow(BEN, { providerAccountId: 'google-ben' })
    const before = [await readUsers(), await readSessions()]
    expect(await googleSignInState(ADA)).toEqual({ linked: true, held: null })
    expect(await unlinkGoogleAccount(ADA)).toBeNull()
    expect(await googleSignInState(ADA)).toEqual({ linked: false, held: null })
    expect((await readAccounts()).map(({ userId }) => userId)).toEqual([BEN])
    expect([await readUsers(), await readSessions()]).toEqual(before)
  })

  it.each<readonly [string, () => unknown]>([
    ['no email can be sent', () => vi.mocked(emailIsOn).mockReturnValue(false)],
    ['the address is not verified', () => db.update(users).set({ emailIsVerified: false })],
    [
      'two accounts hold the address',
      () => db.update(users).set({ email: 'ADA@example.test' }).where(eq(users.id, BEN)),
    ],
  ])('is refused when %s', async (_label, arrange) => {
    await googleRow(ADA)
    await arrange()
    expect(await googleSignInState(ADA)).toEqual({ linked: true, held: 'email' })
    expect(await unlinkGoogleAccount(ADA)).toBe('email')
    expect(await readAccounts()).toHaveLength(1)
  })

  it('waits for a calendar the sign-in still holds to be disconnected', async () => {
    await googleRow(ADA, {
      refresh_token: 'kept',
      scope: `openid ${GOOGLE_CALENDAR_SCOPES.join(' ')}`,
    })
    expect(await googleSignInState(ADA)).toEqual({ linked: true, held: 'calendar' })
    expect(await unlinkGoogleAccount(ADA)).toBe('calendar')
    expect(await readAccounts()).toHaveLength(1)

    await deleteGoogleConnection(ADA)
    expect(await readAccounts()).toHaveLength(1)
    expect(await googleSignInState(ADA)).toEqual({ linked: true, held: null })
    expect(await unlinkGoogleAccount(ADA)).toBeNull()
    expect(await readAccounts()).toEqual([])
  })

  it('leaves an open reset as it was', async () => {
    const { session } = await engine.readSession((await signedIn()).headers())
    await googleRow(ADA)
    await openReset()
    const before = [await db.select().from(mfaResets), await openResetOf(ADA)]
    expect(await resetNeedsGoogle(session!)).toBe(true)
    expect(await unlinkGoogleAccount(ADA)).toBeNull()
    expect([await db.select().from(mfaResets), await openResetOf(ADA)]).toEqual(before)
    expect(await resetNeedsGoogle(session!)).toBe(false)
  })
})
