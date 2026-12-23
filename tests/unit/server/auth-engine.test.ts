// @vitest-environment node
import type { Pool } from 'pg'
import type { Logger } from 'pino'
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The real engine and its settings over a store in memory. The suite that runs
// every flow against Postgres is tests/integration/auth-engine.pg.test.ts; this
// one holds the settings themselves, and what the engine asks of Cybond.
const { store, steps, log, linkGoogleAccount, reportError } = vi.hoisted(() => ({
  store: { user: [], account: [], session: [] } as Record<string, Record<string, unknown>[]>,
  steps: {
    afterSignIn: vi.fn(),
    emailIsTaken: vi.fn(),
    endReplacedSession: vi.fn(),
    holdersOf: vi.fn(),
    markEmailVerified: vi.fn(),
    passkeyIsHeld: vi.fn(),
    welcomeNewUser: vi.fn(),
  },
  linkGoogleAccount: vi.fn(),
  reportError: vi.fn(),
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock('@/env', () => ({
  env: {
    AUTH_SECRET: 'a-test-secret-of-at-least-32-characters',
    AUTH_GOOGLE_ID: 'integration-google-id',
    AUTH_GOOGLE_SECRET: 'google-secret',
    NEXT_PUBLIC_APP_URL: 'http://localhost:3000',
  },
}))
vi.mock('@/server/auth/sign-in-steps', () => steps)
vi.mock('@/server/auth/google-link', () => ({ linkGoogleAccount }))
vi.mock('@/lib/report-error', () => ({ reportError }))
vi.mock('better-auth/adapters/drizzle', async () => {
  const { memoryAdapter } = await import('better-auth/adapters/memory')
  return { drizzleAdapter: () => memoryAdapter(store) }
})

import { createAuthEngine } from '@/server/auth/engine'
import {
  Browser,
  returnFromGoogle,
  signInWithGoogle,
  type GooglePerson,
} from '../../integration/support/google-sign-in'

const engine = createAuthEngine({} as Pool, log as unknown as Logger)
const ada: GooglePerson = {
  sub: 'google-ada',
  email: 'ada@example.test',
  email_verified: true,
  name: 'Ada Example',
  picture: 'https://example.test/ada.png',
}
const landing = (answer: Response) => answer.headers.get('location')

beforeEach(() => {
  for (const rows of Object.values(store)) rows.length = 0
  vi.resetAllMocks()
  steps.emailIsTaken.mockResolvedValue(false)
})

describe('a new person', () => {
  it('is welcomed, then signed in, and reads back as themselves', async () => {
    const browser = new Browser()
    expect(landing(await signInWithGoogle(engine, ada, browser))).toBe('/calendar')
    const { session } = await engine.readSession(browser.headers())
    const { id } = session!.user
    expect(session).toEqual({
      id: expect.any(String),
      mfaPassedAt: null,
      emailPassedAt: null,
      byEmailCode: false,
      startedAt: expect.any(Date),
      user: {
        id,
        name: 'Ada Example',
        email: 'ada@example.test',
        emailVerified: true,
        image: 'https://example.test/ada.png',
        plan: null,
      },
    })
    expect(steps.welcomeNewUser).toHaveBeenCalledExactlyOnceWith(id, 'Ada Example')
    expect(steps.afterSignIn).toHaveBeenCalledExactlyOnceWith(id)
    expect(steps.markEmailVerified).not.toHaveBeenCalled()
  })

  it('has a null name and picture when Google sends neither', async () => {
    const browser = new Browser()
    await signInWithGoogle(engine, { ...ada, name: undefined, picture: undefined }, browser)
    const { session } = await engine.readSession(browser.headers())
    expect(session!.user).toMatchObject({ name: null, image: null })
    expect(steps.welcomeNewUser).toHaveBeenCalledWith(session!.user.id, null)
  })

  it('leaves none of Google’s tokens, and no address or browser of the visitor', async () => {
    await signInWithGoogle(engine, ada)
    const kept = JSON.stringify(store)
    expect(store.account).toHaveLength(1)
    expect(kept).not.toMatch(/google-access|google-refresh|id_token/)
    expect(store.session![0]!.ipAddress ?? null).toBeNull()
    expect(store.session![0]!.userAgent ?? null).toBeNull()
  })

  it.each([
    ['Google has not verified the address', { ...ada, email_verified: false }, false],
    ['another account holds the address', ada, true],
  ])('is refused when %s', async (_label, person, taken) => {
    steps.emailIsTaken.mockResolvedValue(taken)
    const answer = await signInWithGoogle(engine, person)
    const { pathname, searchParams } = new URL(landing(answer)!, 'http://localhost:3000')
    expect(pathname).toBe('/login')
    expect(searchParams.get('error')).toBe(taken ? 'account_not_linked' : 'email_not_verified')
    expect(store.user).toEqual([])
    expect(store.session).toEqual([])
  })
})

describe('a failure on the way in', () => {
  it('signs nobody in, and is logged as an error, not as text', async () => {
    const failure = new Error('db down')
    steps.emailIsTaken.mockRejectedValue(failure)
    const answer = await signInWithGoogle(engine, ada)
    expect(answer.headers.getSetCookie().join()).not.toMatch(/session_token=[^;]/)
    expect(store.session).toEqual([])
    expect(log.error).toHaveBeenCalledWith({ err: failure }, expect.any(String))
  })

  it('is logged by Cybond’s own line when the engine has no answer for it', async () => {
    const failure = new Error('db down')
    steps.afterSignIn.mockRejectedValue(failure)
    await signInWithGoogle(engine, ada)
    expect(log.error).toHaveBeenCalledWith({ err: failure }, 'sign-in failed')
  })
})

describe('someone who has an account', () => {
  it('has the address recorded as verified, only when Google vouches for it', async () => {
    await signInWithGoogle(engine, ada)
    await signInWithGoogle(engine, { ...ada, email_verified: false })
    expect(steps.markEmailVerified).not.toHaveBeenCalled()
    await signInWithGoogle(engine, ada)
    expect(steps.markEmailVerified).toHaveBeenCalledExactlyOnceWith(
      store.user![0]!.id,
      'ada@example.test',
    )
    expect(store.user).toHaveLength(1)
  })
})

describe('the trip to Google and the session', () => {
  it('asks for the sign-in scopes alone', async () => {
    const { url } = await engine.startGoogleSignIn(new Headers(), {
      returnTo: '/calendar',
      errorTo: '/login',
    })
    const { searchParams } = new URL(url)
    expect(searchParams.get('scope')).toBe('openid email profile')
    expect(searchParams.get('redirect_uri')).toBe('http://localhost:3000/api/auth/callback/google')
    expect(searchParams.has('include_granted_scopes')).toBe(false)
  })

  it('is refused without the cookie the trip began with', async () => {
    const answer = await returnFromGoogle(
      engine,
      new Browser(),
      new URLSearchParams({ code: 'code', state: 'made-up' }),
      ada,
    )
    expect(landing(answer)).toMatch(/^(?:http:\/\/localhost:3000)?\/login\?error=/)
    expect(store.user).toEqual([])
  })

  it('ends at sign-out, and is nobody without a cookie', async () => {
    const browser = new Browser()
    await signInWithGoogle(engine, ada, browser)
    const headers = browser.headers()
    browser.take(await engine.signOut(headers))
    expect([...browser.cookies.keys()]).not.toContain('cybond.session_token')
    expect((await engine.readSession(headers, { refresh: true })).session).toBeNull()
    expect((await engine.readSession(new Headers())).session).toBeNull()
  })
})

describe('adding Google to the account that is signed in', () => {
  const work: GooglePerson = { ...ada, sub: 'google-work', email: 'work@example.test' }

  async function link(person: GooglePerson, browser: Browser): Promise<string | null> {
    const { url, setCookies } = await engine.startGoogleLink(
      browser.headers(),
      '/settings/security',
    )
    browser.take(setCookies)
    const state = new URL(url).searchParams.get('state')!
    const query = new URLSearchParams({ code: 'code', state })
    return landing(await returnFromGoogle(engine, browser, query, person))
  }

  it('leaves the adding to the guarded statement, with this browser’s own session', async () => {
    const browser = new Browser()
    await signInWithGoogle(engine, ada, browser)
    const { userId, token } = store.session![0]!
    const before = structuredClone(store)
    linkGoogleAccount.mockImplementation(async () => {
      store.account!.push({
        id: 'new',
        userId,
        provider: 'google',
        providerAccountId: 'google-work',
      })
      return null
    })
    expect(await link(work, browser)).toBe('/settings/security')
    expect(linkGoogleAccount).toHaveBeenCalledExactlyOnceWith({
      userId,
      sessionToken: token,
      googleId: 'google-work',
    })
    expect(store.account).toHaveLength(2)
    expect(JSON.stringify(store)).not.toContain('google-access')
    expect([store.user, store.session]).toEqual([before.user, before.session])
  })

  it.each([
    ['it is refused', work, 'google_already_linked'],
    ['the statement left no row behind', work, null],
    ['Google has not verified the address', { ...work, email_verified: false }, null],
  ])('adds nothing of its own when %s', async (_label, person, refusal) => {
    const browser = new Browser()
    await signInWithGoogle(engine, ada, browser)
    linkGoogleAccount.mockResolvedValue(refusal)
    expect(await link(person, browser)).toMatch(/^\/settings\/security\?error=/)
    expect(store.account).toHaveLength(1)
  })

  it('hands on no session when the browser has lost it', async () => {
    const browser = new Browser()
    await signInWithGoogle(engine, ada, browser)
    linkGoogleAccount.mockResolvedValue('unable_to_link_account')
    const { url, setCookies } = await engine.startGoogleLink(
      browser.headers(),
      '/settings/security',
    )
    browser.take(setCookies)
    browser.cookies.delete('cybond.session_token')
    const state = new URL(url).searchParams.get('state')!
    await returnFromGoogle(engine, browser, new URLSearchParams({ code: 'code', state }), work)
    expect(linkGoogleAccount).toHaveBeenCalledWith(expect.objectContaining({ sessionToken: '' }))
  })
})

describe('signing in again in the same browser', () => {
  it('ends the session that browser held, and no other', async () => {
    const browser = new Browser()
    await signInWithGoogle(engine, ada, browser)
    expect(steps.endReplacedSession).not.toHaveBeenCalled()
    const { token } = store.session![0]!
    await signInWithGoogle(engine, ada, browser)
    expect(steps.endReplacedSession).toHaveBeenCalledExactlyOnceWith(token)
  })
})

describe('a session opened by a passkey', () => {
  it('has passed the second step from the start', async () => {
    await signInWithGoogle(engine, ada, new Browser())
    const userId = String(store.user![0]!.id)
    store.session!.length = 0

    const browser = new Browser()
    steps.passkeyIsHeld.mockResolvedValue(true)
    const setCookies = await engine.openPasskeySession(browser.headers(), {
      userId,
      passkeyId: 'p1',
    })
    browser.take(setCookies!)
    expect(steps.passkeyIsHeld).toHaveBeenCalledExactlyOnceWith('p1')
    const { session } = await engine.readSession(browser.headers())
    expect(session).toMatchObject({ user: { id: userId }, mfaPassedAt: expect.any(Date) })
  })

  it('is not left open when the passkey was removed since its check', async () => {
    await signInWithGoogle(engine, ada, new Browser())
    const owner = { userId: String(store.user![0]!.id), passkeyId: 'p1' }
    store.session!.length = 0
    steps.passkeyIsHeld.mockResolvedValue(false)
    expect(await engine.openPasskeySession(new Headers(), owner)).toBeNull()
    expect(store.session).toEqual([])
  })

  it('is not opened for an account that is gone', async () => {
    const owner = { userId: 'nobody', passkeyId: 'p1' }
    await expect(engine.openPasskeySession(new Headers(), owner)).rejects.toThrow()
    expect(store.session).toEqual([])
  })
})

describe('a session opened by an emailed code', () => {
  const ADA = 'ada@example.test'

  async function adaIsHere(): Promise<string> {
    await signInWithGoogle(engine, ada, new Browser())
    store.session!.length = 0
    return String(store.user![0]!.id)
  }

  it('makes the account of a new address, and still owes any second step', async () => {
    steps.holdersOf.mockResolvedValue([])
    const browser = new Browser()
    browser.take((await engine.openEmailSession(browser.headers(), ADA))!)
    const { session } = await engine.readSession(browser.headers())
    expect(session).toMatchObject({
      byEmailCode: true,
      mfaPassedAt: null,
      user: { email: ADA, emailVerified: true, name: null, image: null },
    })
    expect(steps.welcomeNewUser).toHaveBeenCalledExactlyOnceWith(session!.user.id, null)
    expect(steps.afterSignIn).toHaveBeenCalledExactlyOnceWith(session!.user.id)
  })

  it('is for the account that holds the address', async () => {
    const id = await adaIsHere()
    steps.holdersOf.mockResolvedValue([{ id, verified: true }])
    const browser = new Browser()
    browser.take((await engine.openEmailSession(browser.headers(), ADA))!)
    const { session } = await engine.readSession(browser.headers())
    expect(session).toMatchObject({ byEmailCode: true, user: { id } })
    expect(store.user).toHaveLength(1)
  })

  it.each([
    ['nobody vouched for the address', [{ id: 'a', verified: false }]],
    [
      'two accounts hold it',
      [
        { id: 'a', verified: true },
        { id: 'b', verified: true },
      ],
    ],
  ])('is not opened when %s', async (_label, holders) => {
    steps.holdersOf.mockResolvedValue(holders)
    expect(await engine.openEmailSession(new Headers(), ADA)).toBeNull()
    expect(store).toEqual({ user: [], account: [], session: [] })
  })

  it('is for the account another browser made in the same moment', async () => {
    const id = await adaIsHere()
    steps.emailIsTaken.mockResolvedValue(true)
    steps.holdersOf.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id, verified: true }])
    expect(await engine.openEmailSession(new Headers(), ADA)).not.toBeNull()
    expect(store.session).toMatchObject([{ userId: id }])
    expect(store.user).toHaveLength(1)
  })

  it.each([
    ['cannot be made', () => steps.holdersOf.mockResolvedValue([])],
    ['cannot be looked up', () => steps.holdersOf.mockRejectedValue(new Error(`params: ${ADA}`))],
    ['is gone again', () => steps.holdersOf.mockResolvedValue([{ id: 'gone', verified: true }])],
  ])('fails without naming the address when the account %s', async (_label, arrange) => {
    steps.emailIsTaken.mockResolvedValue(true)
    arrange()
    const failure = await engine.openEmailSession(new Headers(), ADA).catch((err: unknown) => err)
    expect(failure).toBeInstanceOf(Error)
    expect((failure as Error).message).not.toContain(ADA)
    expect((failure as Error).cause).toBeUndefined()
    expect(reportError).toHaveBeenCalledOnce()
    expect(store.session).toEqual([])
  })
})
