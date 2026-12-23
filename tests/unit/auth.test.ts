// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The app's side of the sign-in engine (src/auth.ts). The engine itself runs
// for real, against Postgres, in tests/integration/auth-engine.pg.test.ts.
const { engine, createAuthPool, jar, redirect, envMock, REQUEST_HEADERS } = vi.hoisted(() => ({
  engine: {
    readSession: vi.fn(),
    startGoogleSignIn: vi.fn(),
    handleCallback: vi.fn(),
    signOut: vi.fn(),
  },
  createAuthPool: vi.fn(),
  jar: { set: vi.fn() },
  redirect: vi.fn(),
  envMock: { DATABASE_URL: 'postgresql://app' } as Record<string, string>,
  REQUEST_HEADERS: new Headers({ cookie: 'cybond.session_token=a.b' }),
}))
vi.mock('@/env', () => ({ env: envMock }))
vi.mock('@/lib/logger', () => ({ logger: {} }))
vi.mock('@/server/auth/pool', () => ({ createAuthPool }))
vi.mock('@/server/auth/engine', () => ({ createAuthEngine: () => engine }))
vi.mock('next/headers', () => ({
  headers: async () => REQUEST_HEADERS,
  cookies: async () => jar,
}))
vi.mock('next/navigation', () => ({ redirect }))

import { auth, handleGoogleCallback, proxySession, signInWithGoogle, signOut } from '@/auth'

const SESSION = { user: { id: 'user-1' } }

beforeEach(() => {
  for (const mock of [...Object.values(engine), jar.set, redirect]) mock.mockReset()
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
    engine.readSession.mockResolvedValue({ session: SESSION, setCookies: [] })
    expect(await auth()).toBe(SESSION)
    expect(engine.readSession).toHaveBeenCalledExactlyOnceWith(REQUEST_HEADERS, { refresh: false })
  })

  it('reads as signed out when the database cannot be asked', async () => {
    engine.readSession.mockRejectedValue(new Error('db down'))
    expect(await auth()).toBeNull()
  })
})

describe('proxySession', () => {
  const request = new Request('http://localhost/calendar')

  it('extends the session and hands on the cookies that go with it', async () => {
    const read = { session: SESSION, setCookies: ['a=b'] }
    engine.readSession.mockResolvedValue(read)
    expect(await proxySession(request)).toBe(read)
    expect(engine.readSession).toHaveBeenCalledExactlyOnceWith(request.headers, { refresh: true })
  })

  it('opens nothing and clears nothing when the database cannot be asked', async () => {
    engine.readSession.mockRejectedValue(new Error('db down'))
    expect(await proxySession(request)).toEqual({ session: null, setCookies: [] })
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

  it('hands Google’s answer to the engine as it came', async () => {
    const response = new Response(null, { status: 302 })
    engine.handleCallback.mockResolvedValue(response)
    const request = new Request('http://localhost/api/auth/callback/google?code=c&state=s')
    expect(await handleGoogleCallback(request)).toBe(response)
    expect(engine.handleCallback).toHaveBeenCalledExactlyOnceWith(request)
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
