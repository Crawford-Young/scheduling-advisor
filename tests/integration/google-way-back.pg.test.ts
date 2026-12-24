import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The two ways a Google calendar is connected, and a change of `GOOGLE_OWN_CONNECT`
// between them (cybond-specs#63), on a real Postgres. The connect actions, the
// callback, the disconnect and the sign-in's sync are the real ones; Google is
// answered here, and the switch is set by each case.

const world = vi.hoisted(() => ({
  ownConnect: true,
  cookies: new Map<string, string>(),
  signIn: vi.fn(),
}))

vi.mock('server-only', () => ({}))
vi.mock('@/server/connections/own-connect', () => ({
  get GOOGLE_OWN_CONNECT() {
    return world.ownConnect
  },
}))
vi.mock('@/auth', () => ({
  auth: async () => ({ user: { id: '93000000-0000-4000-8000-000000000641' } }),
  signIn: world.signIn,
}))
vi.mock('@/lib/redis', () => ({
  redis: { set: async () => 'OK', eval: async () => 1 },
  ratelimit: { limit: async () => ({ success: true }) },
  googleDisconnectRatelimit: { limit: async () => ({ success: true }) },
}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('next/headers', () => ({
  cookies: async () => ({
    set: (name: string | { name: string }, value?: string) => {
      if (typeof name === 'string') world.cookies.set(name, value ?? '')
    },
  }),
}))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw new Error(`redirect ${url}`)
  },
}))

import { eq } from 'drizzle-orm'
import { NextRequest } from 'next/server'
import { GET as callback } from '@/app/api/connect/google/callback/route'
import { db } from '@/db'
import { accounts, connections, googleImportCalendars, users } from '@/db/schema'
import { syncGoogleAccount } from '@/lib/google-account-sync'
import { CALENDAR_CONNECT_SCOPE } from '@/lib/google-calendar-scopes'
import { decryptToken, encryptToken } from '@/lib/token-crypto'
import { prepareGoogleRevoke } from '@/server/account-delete/google'
import { connectGoogleCalendar, disconnectGoogleCalendar } from '@/server/actions/google-calendar'
import {
  getConnection,
  markReconnectNeeded,
  saveAccessToken,
  type ReadConnection,
} from '@/server/connections/store'
import { getCalendarConnection } from '@/server/queries/google-calendar-connection'
import { resetDatabase } from '../e2e/support/database'

const USER = '93000000-0000-4000-8000-000000000641'
/** The Google account the person signs in with, and one they do not. */
const SIGN_IN = 'google-sign-in-641'
const OTHER = 'google-other-641'
const IDENTITY_SCOPE = 'openid email profile'
const PICKED = 'team@group.calendar.google.com'
const HOUR_SECONDS = 3600
const COOKIE = '__Host-cy_google'

/** What the fake Google was sent: the tokens revoked, and the nonce each code answers. */
const revoked: string[] = []
const nonces = new Map<string, string>()

/** A code names its Google account; the ID token is for the nonce that account was asked with. */
function googleToken(body: URLSearchParams): Response {
  const account = body.get('code')
  if (account === null) return Response.json({})
  const claims = {
    aud: 'integration-google-id',
    iss: 'https://accounts.google.com',
    exp: Math.floor(Date.now() / 1000) + HOUR_SECONDS,
    nonce: nonces.get(account),
    sub: account,
  }
  return Response.json({
    access_token: `access-${account}`,
    refresh_token: `refresh-${account}`,
    expires_in: HOUR_SECONDS,
    scope: CALENDAR_CONNECT_SCOPE,
    id_token: `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`,
  })
}

/** Google is answered here; the database's requests go on; nothing else may leave. */
const send = globalThis.fetch
const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input)
  if (url.hostname === 'oauth2.googleapis.com') {
    const body = new URLSearchParams(String(init?.body))
    if (url.pathname === '/token') return googleToken(body)
    revoked.push(body.get('token') ?? '')
    return new Response(null, { status: 200 })
  }
  // The database is the local shim, under its own address or the driver's placeholder one.
  if (url.hostname !== '127.0.0.1' && url.hostname !== 'api.neon-e2e.invalid') {
    throw new Error(`Unexpected request to ${url.hostname}`)
  }
  return send(input, init)
}

/** A connect started by the action while the switch is on: where it sends the person. */
async function startOwnConnect(): Promise<URL> {
  const error = await connectGoogleCalendar('/calendar').then(
    () => null,
    (thrown: Error) => thrown,
  )
  return new URL(error!.message.replace('redirect ', ''))
}

/** Google's answer for `account`: the callback's response. */
async function answer(consent: URL, account: string): Promise<Response> {
  nonces.set(account, consent.searchParams.get('nonce')!)
  const url = new URL(consent.searchParams.get('redirect_uri')!)
  url.search = new URLSearchParams({
    code: account,
    state: consent.searchParams.get('state')!,
  }).toString()
  return callback(
    new NextRequest(url, { headers: { cookie: `${COOKIE}=${world.cookies.get(COOKIE)}` } }),
  )
}

const connectOwn = async (account: string): Promise<Response> =>
  answer(await startOwnConnect(), account)

/** What the Auth.js `signIn` event does once Google grants a calendar to `account`. */
const signInWithCalendar = (account: string): Promise<void> =>
  syncGoogleAccount({
    provider: 'google',
    type: 'oidc',
    providerAccountId: account,
    scope: CALENDAR_CONNECT_SCOPE,
    access_token: `signin-access-${account}`,
    refresh_token: `signin-refresh-${account}`,
    expires_at: Math.floor(Date.now() / 1000) + HOUR_SECONDS,
  })

const ownRows = () => db.select().from(connections).where(eq(connections.userId, USER))
const signInRows = () => db.select().from(accounts).where(eq(accounts.userId, USER))
const picked = async (): Promise<boolean[]> =>
  (await db.select().from(googleImportCalendars)).map(({ selected }) => selected)

async function pickCalendar(): Promise<void> {
  await db.insert(googleImportCalendars).values({
    userId: USER,
    calendarId: PICKED,
    summary: 'Team',
    accessRole: 'owner',
    selected: true,
  })
}

async function asRead(): Promise<ReadConnection> {
  const { id, userId, providerAccountId, refreshToken } = (await getConnection(USER, 'google'))!
  return { id, userId, providerAccountId, refreshToken: refreshToken! }
}

/** A connect that left for Auth.js: the action called its `signIn`, and sent no one to Google itself. */
async function expectSignInConnect(): Promise<void> {
  world.signIn.mockClear()
  await connectGoogleCalendar('/calendar')
  expect(world.signIn).toHaveBeenCalledExactlyOnceWith(
    'google',
    { redirectTo: '/calendar' },
    expect.objectContaining({ scope: CALENDAR_CONNECT_SCOPE, prompt: 'consent' }),
  )
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({ id: USER, email: 'pg-way-back@example.test' })
  globalThis.fetch = fakeFetch
})

afterAll(() => {
  globalThis.fetch = send
})

beforeEach(async () => {
  world.ownConnect = true
  world.cookies.clear()
  revoked.length = 0
  await db.delete(googleImportCalendars)
  await db.delete(connections)
  await db.delete(accounts)
  // As after a first sign-in: an identity, and no calendar.
  await db.insert(accounts).values({
    userId: USER,
    type: 'oidc',
    provider: 'google',
    providerAccountId: SIGN_IN,
    scope: IDENTITY_SCOPE,
    access_token: encryptToken('identity-access'),
  })
})

describe.each([
  ['the sign-in’s Google account', SIGN_IN],
  ['another Google account', OTHER],
])('the switch goes back off with %s connected the new way', (_, account) => {
  beforeEach(async () => {
    await connectOwn(account)
    await pickCalendar()
    world.ownConnect = false
  })

  it('keeps reading and refreshing the connection', async () => {
    await saveAccessToken(await asRead(), 'refreshed', null)

    const held = await getConnection(USER, 'google')
    expect(held).toMatchObject({ providerAccountId: account, status: 'active' })
    expect(held!.id).not.toBeNull()
    expect(decryptToken(held!.accessToken!)).toBe('refreshed')
    await expect(getCalendarConnection(USER)).resolves.toBe('connected')
    expect(await picked()).toEqual([true])
  })

  it('asks for a reconnect once the grant ends, and starts it through Auth.js', async () => {
    await markReconnectNeeded(await asRead())

    await expect(getCalendarConnection(USER)).resolves.toBe('reconnect_needed')
    await expectSignInConnect()
  })

  it('moves to the sign-in row when the sign-in’s account is connected', async () => {
    await signInWithCalendar(SIGN_IN)

    expect(await ownRows()).toEqual([])
    const held = await getConnection(USER, 'google')
    expect(held).toMatchObject({ id: null, providerAccountId: SIGN_IN, status: 'active' })
    // The same account keeps its picked calendars; another one's stop, and its grant is ended.
    expect(await picked()).toEqual([account === SIGN_IN])
    expect(revoked).toEqual(account === SIGN_IN ? [] : [`refresh-${account}`])
  })

  it('disconnects', async () => {
    await expect(disconnectGoogleCalendar()).resolves.toEqual({
      leftAtGoogle: false,
      unfinished: null,
    })

    await expect(getCalendarConnection(USER)).resolves.toBe('not_connected')
    expect(await ownRows()).toEqual([])
    expect(revoked).toContain(`refresh-${account}`)
    expect(await picked()).toEqual([false])
  })

  it('ends the grant when the account is deleted', async () => {
    const revoke = await prepareGoogleRevoke(USER)
    await db.delete(connections)
    await db.delete(accounts)

    await expect(revoke()).resolves.toBeUndefined()
    expect(revoked).toContain(`refresh-${account}`)
  })
})

// The Auth.js connect takes only an account they sign in with, so these are the ways out.
describe('a connection to another Google account that waits for a reconnect, the switch off', () => {
  beforeEach(async () => {
    await connectOwn(OTHER)
    await pickCalendar()
    world.ownConnect = false
    await markReconnectNeeded(await asRead())
    await expect(getCalendarConnection(USER)).resolves.toBe('reconnect_needed')
  })

  it('disconnects', async () => {
    await expect(disconnectGoogleCalendar()).resolves.toEqual({
      leftAtGoogle: false,
      unfinished: null,
    })

    await expect(getCalendarConnection(USER)).resolves.toBe('not_connected')
    expect(await ownRows()).toEqual([])
    expect(await picked()).toEqual([false])
  })

  it('gives way to the sign-in’s account, and the other account’s import stops', async () => {
    await expectSignInConnect()

    await signInWithCalendar(SIGN_IN)

    expect(await ownRows()).toEqual([])
    await expect(getConnection(USER, 'google')).resolves.toMatchObject({
      id: null,
      providerAccountId: SIGN_IN,
      status: 'active',
    })
    await expect(getCalendarConnection(USER)).resolves.toBe('connected')
    expect(await picked()).toEqual([false])
  })
})

describe('a change of the switch', () => {
  it('lets a consent that began with it on finish once it is off', async () => {
    const consent = await startOwnConnect()
    world.ownConnect = false

    const response = await answer(consent, OTHER)

    expect(response.headers.get('location')).toBe('http://localhost:3000/calendar')
    await expect(getConnection(USER, 'google')).resolves.toMatchObject({
      providerAccountId: OTHER,
      status: 'active',
    })
  })

  it('keeps reading and refreshing a sign-in’s calendar once it is on', async () => {
    await signInWithCalendar(SIGN_IN)

    await saveAccessToken(await asRead(), 'refreshed', null)

    await expect(getConnection(USER, 'google')).resolves.toMatchObject({ id: null })
    expect(decryptToken((await signInRows())[0]!.access_token!)).toBe('refreshed')
    expect(await ownRows()).toEqual([])
  })

  it('moves a sign-in’s calendar to a connection on a reconnect of the same account', async () => {
    await signInWithCalendar(SIGN_IN)
    await pickCalendar()

    await connectOwn(SIGN_IN)

    await expect(getConnection(USER, 'google')).resolves.toMatchObject({
      providerAccountId: SIGN_IN,
      status: 'active',
    })
    expect(await ownRows()).toHaveLength(1)
    expect((await signInRows())[0]).toMatchObject({ scope: IDENTITY_SCOPE, refresh_token: null })
    expect(await picked()).toEqual([true])
  })

  it('does not put another account in place of a sign-in’s working calendar', async () => {
    await signInWithCalendar(SIGN_IN)

    const response = await connectOwn(OTHER)

    expect(response.headers.get('location')).toBe(
      'http://localhost:3000/settings?connect=other-account#integrations',
    )
    await expect(getConnection(USER, 'google')).resolves.toMatchObject({
      id: null,
      providerAccountId: SIGN_IN,
    })
  })
})
