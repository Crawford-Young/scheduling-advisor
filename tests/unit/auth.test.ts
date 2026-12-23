// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The app's side of the sign-in engine (src/auth.ts). The engine itself runs
// for real, against Postgres, in tests/integration/auth-engine.pg.test.ts.
const { engine, stepOwed, createAuthPool, jar, redirect, envMock, REQUEST_HEADERS } = vi.hoisted(
  () => ({
    engine: {
      readSession: vi.fn(),
      startGoogleLink: vi.fn(),
      startGoogleSignIn: vi.fn(),
      handleCallback: vi.fn(),
      signOut: vi.fn(),
      openEmailSession: vi.fn(),
      openPasskeySession: vi.fn(),
    },
    stepOwed: vi.fn(),
    createAuthPool: vi.fn(),
    jar: { set: vi.fn() },
    redirect: vi.fn(),
    envMock: { DATABASE_URL: 'postgresql://app' } as Record<string, string>,
    REQUEST_HEADERS: new Headers({ cookie: 'cybond.session_token=a.b' }),
  }),
)
vi.mock('@/env', () => ({ env: envMock }))
vi.mock('@/lib/logger', () => ({ logger: {} }))
vi.mock('@/server/auth/pool', () => ({ createAuthPool }))
vi.mock('@/server/mfa/state', () => ({ stepOwed }))
vi.mock('@/server/auth/engine', () => ({ createAuthEngine: () => engine }))
vi.mock('next/headers', () => ({
  headers: async () => REQUEST_HEADERS,
  cookies: async () => jar,
}))
vi.mock('next/navigation', () => ({ redirect }))

import {
  auth,
  handleGoogleCallback,
  openEmailSession,
  openPasskeySession,
  openSession,
  stillSignedIn,
  proxySession,
  signInWithGoogle,
  startGoogleLink,
  signOut,
} from '@/auth'

const SESSION = { user: { id: 'user-1' } }
const PASSKEY_OWNER = { userId: 'user-1', passkeyId: 'passkey-1' }
const OPEN = {
  ...SESSION,
  id: 'session-1',
  startedAt: new Date(0),
  mfaPassedAt: null,
  emailPassedAt: null,
  byEmailCode: false,
}

beforeEach(() => {
  for (const mock of [...Object.values(engine), jar.set, redirect]) mock.mockReset()
  stepOwed.mockReset().mockResolvedValue('nothing')
  redirect.mockImplementation((url: string) => {
    throw new Error(`redirect ${url}`)
  })
})

describe('the database the engine uses', () => {
  it('is the app’s own unless another is named', async () => {
    vi.resetModules()
    await import('@/auth')
    expect(createAuthPool).toHaveBeenLastCalledWith('postgresql://app')
    vi.resetModules()
    envMock.AUTH_DATABASE_URL = 'postgresql://sign-in'
    await import('@/auth')
    delete envMock.AUTH_DATABASE_URL
    expect(createAuthPool).toHaveBeenLastCalledWith('postgresql://sign-in')
  })
})

describe('auth', () => {
  it('reads the session, and never extends it: a page cannot set the cookie', async () => {
    engine.readSession.mockResolvedValue({ session: OPEN, setCookies: [] })
    expect(await auth()).toEqual(SESSION)
    expect(engine.readSession).toHaveBeenCalledExactlyOnceWith(REQUEST_HEADERS, { refresh: false })
  })

  it('reads as signed out when the database cannot be asked', async () => {
    engine.readSession.mockRejectedValue(new Error('db down'))
    expect(await auth()).toBeNull()
  })

  it('reads as signed out while the second step is still to pass', async () => {
    engine.readSession.mockResolvedValue({ session: OPEN, setCookies: [] })
    stepOwed.mockResolvedValue('pass')
    expect(await auth()).toBeNull()
    expect(stepOwed).toHaveBeenCalledExactlyOnceWith(OPEN)
  })

  it('reads as signed out when nobody can say whether there is a second step', async () => {
    engine.readSession.mockResolvedValue({ session: OPEN, setCookies: [] })
    stepOwed.mockRejectedValue(new Error('db down'))
    expect(await auth()).toBeNull()
  })
})

describe('stillSignedIn', () => {
  it.each([
    [OPEN, 'nothing', true],
    [OPEN, 'pass', false],
    [null, 'nothing', false],
  ])('answers for the session as it is now', async (session, owed, still) => {
    engine.readSession.mockResolvedValue({ session, setCookies: [] })
    stepOwed.mockResolvedValue(owed)
    expect(await stillSignedIn()).toBe(still)
    expect(engine.readSession).toHaveBeenCalledExactlyOnceWith(REQUEST_HEADERS, { refresh: false })
  })

  it('does not guess when the database cannot be asked', async () => {
    engine.readSession.mockRejectedValue(new Error('db down'))
    await expect(stillSignedIn()).rejects.toThrow('db down')
  })
})

describe('openSession', () => {
  it.each([
    ['nothing', false, false],
    ['pass', true, false],
    ['set-up', true, true],
  ])('hands on the session and what it owes: %s', async (owed, pending, mustSetUp) => {
    engine.readSession.mockResolvedValue({ session: OPEN, setCookies: [] })
    stepOwed.mockResolvedValue(owed)
    expect(await openSession()).toEqual({ session: OPEN, pending, mustSetUp })
  })

  it('is nobody for a signed-out browser', async () => {
    engine.readSession.mockResolvedValue({ session: null, setCookies: [] })
    expect(await openSession()).toEqual({ session: null, pending: false, mustSetUp: false })
    expect(stepOwed).not.toHaveBeenCalled()
  })
})

describe('proxySession', () => {
  const request = new Request('http://localhost/calendar')

  it('extends the session and hands on the cookies that go with it', async () => {
    engine.readSession.mockResolvedValue({ session: OPEN, setCookies: ['a=b'] })
    expect(await proxySession(request)).toEqual({
      session: SESSION,
      pending: false,
      setCookies: ['a=b'],
    })
    expect(engine.readSession).toHaveBeenCalledExactlyOnceWith(request.headers, { refresh: true })
  })

  it('gives no session while the second step is still to pass, and says so', async () => {
    engine.readSession.mockResolvedValue({ session: OPEN, setCookies: ['a=b'] })
    stepOwed.mockResolvedValue('pass')
    expect(await proxySession(request)).toEqual({
      session: null,
      pending: true,
      setCookies: ['a=b'],
    })
  })

  it('opens nothing and clears nothing when the database cannot be asked', async () => {
    engine.readSession.mockRejectedValue(new Error('db down'))
    expect(await proxySession(request)).toEqual({ session: null, pending: false, setCookies: [] })
  })
})

describe('signing in and out', () => {
  it('goes to Google with the state cookie set, and back to /login on a refusal', async () => {
    engine.startGoogleSignIn.mockResolvedValue({
      url: 'https://accounts.google.com/x',
      setCookies: ['cybond.oauth_state=a%2Bb; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax'],
    })
    await expect(signInWithGoogle('/calendar')).rejects.toThrow(
      'redirect https://accounts.google.com/x',
    )
    expect(engine.startGoogleSignIn).toHaveBeenCalledExactlyOnceWith(REQUEST_HEADERS, {
      returnTo: '/calendar',
      errorTo: '/login?callbackUrl=%2Fcalendar',
    })
    // Decoded: Next encodes the value again as it writes it.
    expect(jar.set).toHaveBeenCalledExactlyOnceWith(
      'cybond.oauth_state',
      'a+b',
      expect.objectContaining({ maxAge: 600, path: '/', httpOnly: true, secure: true }),
    )
  })

  it('goes to Google to add a sign-in, and back to the page that asked', async () => {
    engine.startGoogleLink.mockResolvedValue({
      url: 'https://accounts.google.com/x',
      setCookies: ['cybond.oauth_state=a%2Bb; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax'],
    })
    await expect(startGoogleLink('/settings/security')).rejects.toThrow(
      'redirect https://accounts.google.com/x',
    )
    expect(engine.startGoogleLink).toHaveBeenCalledExactlyOnceWith(
      REQUEST_HEADERS,
      '/settings/security',
    )
    expect(jar.set).toHaveBeenCalledExactlyOnceWith(
      'cybond.oauth_state',
      'a+b',
      expect.objectContaining({ httpOnly: true, secure: true }),
    )
  })

  it('hands Google’s answer to the engine as it came', async () => {
    const response = new Response(null, { status: 302 })
    engine.handleCallback.mockResolvedValue(response)
    const request = new Request('http://localhost/api/auth/callback/google?code=c&state=s')
    expect(await handleGoogleCallback(request)).toBe(response)
    expect(engine.handleCallback).toHaveBeenCalledExactlyOnceWith(request)
  })

  it('opens a session for the owner of a passkey, and writes its cookie', async () => {
    engine.openPasskeySession.mockResolvedValue(['cybond.session_token=a.b; Path=/; HttpOnly'])
    expect(await openPasskeySession(PASSKEY_OWNER)).toBe(true)
    expect(engine.openPasskeySession).toHaveBeenCalledExactlyOnceWith(
      REQUEST_HEADERS,
      PASSKEY_OWNER,
    )
    expect(jar.set).toHaveBeenCalledExactlyOnceWith(
      'cybond.session_token',
      'a.b',
      expect.objectContaining({ path: '/', httpOnly: true }),
    )
  })

  it('writes no cookie when the passkey was removed meanwhile', async () => {
    engine.openPasskeySession.mockResolvedValue(null)
    expect(await openPasskeySession(PASSKEY_OWNER)).toBe(false)
    expect(jar.set).not.toHaveBeenCalled()
  })

  it('ends the session, clears its cookie, then shows the sign-in page', async () => {
    engine.signOut.mockResolvedValue(['cybond.session_token=; Max-Age=0; Path=/; HttpOnly'])
    await expect(signOut()).rejects.toThrow('redirect /login')
    expect(engine.signOut).toHaveBeenCalledExactlyOnceWith(REQUEST_HEADERS)
    expect(jar.set).toHaveBeenCalledExactlyOnceWith(
      'cybond.session_token',
      '',
      expect.objectContaining({ maxAge: 0 }),
    )
  })
})

describe('openEmailSession', () => {
  it('hands this browser the session of whoever holds the address', async () => {
    engine.openEmailSession.mockResolvedValue(['cybond.session_token=a.b; Path=/; HttpOnly'])
    expect(await openEmailSession('ada@example.test')).toBe(true)
    expect(engine.openEmailSession).toHaveBeenCalledExactlyOnceWith(
      REQUEST_HEADERS,
      'ada@example.test',
    )
    expect(jar.set).toHaveBeenCalledExactlyOnceWith(
      'cybond.session_token',
      'a.b',
      expect.objectContaining({ httpOnly: true, path: '/' }),
    )
  })

  it('writes nothing for an address that signs in with Google', async () => {
    engine.openEmailSession.mockResolvedValue(null)
    expect(await openEmailSession('ada@example.test')).toBe(false)
    expect(jar.set).not.toHaveBeenCalled()
  })
})
