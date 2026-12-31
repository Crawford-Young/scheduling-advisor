import { beforeEach, describe, expect, it, vi } from 'vitest'

// cybond-specs#37, design note §2.3, §11 "Consent CSRF". Threat model: a
// client-callable POST endpoint that mints an authorization code for the
// caller's account. Identity from auth() only; the request comes only from
// the signed `__Host-` consent cookie, which must be bound to that user, and
// the form must echo the cookie's nonce. The client and redirect URI are
// re-checked in the database. The answer is a URL the page navigates to
// (CSP form-action 'self' covers redirects, §2.3), never a server redirect.

const { mockUpsertGrant, mockKeepClient, mockIssueCode, mockFindClient, mockLimit, cookieJar } =
  vi.hoisted(() => ({
    mockUpsertGrant: vi.fn(),
    mockKeepClient: vi.fn(),
    mockIssueCode: vi.fn(),
    mockFindClient: vi.fn(),
    mockLimit: vi.fn(),
    cookieJar: { get: vi.fn(), set: vi.fn() },
  }))

vi.mock('@/auth', () => ({
  auth: vi.fn().mockResolvedValue({ user: { id: 'user-1', plan: 'starter' } }),
}))
vi.mock('@/env', () => ({
  env: { AUTH_SECRET: 'a-test-secret-that-is-at-least-32-characters' },
}))
vi.mock('next/headers', () => ({ cookies: vi.fn(async () => cookieJar) }))
vi.mock('@/server/oauth/store', () => ({
  findClient: mockFindClient,
  upsertGrant: mockUpsertGrant,
  keepFirstPartyClient: mockKeepClient,
}))
vi.mock('@/server/oauth/tokens', () => ({ issueAuthorizationCode: mockIssueCode }))
vi.mock('@/server/oauth/authorize-seams', () => ({ limitAuthorize: mockLimit }))

import { auth } from '@/auth'
import { decideAuthorization } from '@/server/actions/oauth-consent'
import {
  CONSENT_COOKIE,
  consentKey,
  newConsentTicket,
  sealConsent,
  type ConsentTicket,
} from '@/server/oauth/consent-cookie'
import { API_RESOURCE, BLOCKER_RESOURCE } from '@/server/oauth/config'
import { APP_CLIENT, APP_CLIENT_ID, APP_REDIRECT_URI } from '@/server/oauth/app-client'
import {
  EXTENSION_CLIENT,
  EXTENSION_CLIENT_ID,
  EXTENSION_REDIRECT_URI,
} from '@/server/oauth/extension-client'
import type { OAuthClient } from '@/server/oauth/store'

const KEY = consentKey('a-test-secret-that-is-at-least-32-characters')
const ORIGIN = 'https://cybond.crawfordyoung.dev'
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
const INVALID = { error: "This request can't be completed. Go back to the app and connect again." }

const CLIENT: OAuthClient = {
  id: 'dcr_abc',
  kind: 'dcr',
  clientName: 'Cla‮ude',
  redirectUris: [REDIRECT],
  clientUri: null,
  metadataExpiresAt: null,
}

function freshTicket(userId = 'user-1'): ConsentTicket {
  return newConsentTicket(
    {
      clientId: 'dcr_abc',
      redirectUri: REDIRECT,
      codeChallenge: CHALLENGE,
      scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
      resource: `${ORIGIN}/api/mcp`,
      state: 'st-123',
    },
    userId,
    Math.floor(Date.now() / 1000),
  )
}

let ticket: ConsentTicket

function withCookie(value: string | undefined): void {
  cookieJar.get.mockImplementation((name: string) =>
    name === CONSENT_COOKIE && value !== undefined ? { name, value } : undefined,
  )
}

function allow(scopes: string[] = ['cybond.write', 'cybond.checkins'], nonce = ticket.nonce) {
  return decideAuthorization({ decision: 'allow', nonce, scopes })
}

function expectCookieCleared(): void {
  expect(cookieJar.set).toHaveBeenCalledWith(CONSENT_COOKIE, '', {
    path: '/',
    httpOnly: true,
    secure: true,
    sameSite: 'lax',
    maxAge: 0,
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  ticket = freshTicket()
  withCookie(sealConsent(ticket, KEY))
  mockFindClient.mockResolvedValue(CLIENT)
  mockLimit.mockResolvedValue('ok')
  mockUpsertGrant.mockResolvedValue('grant-1')
  mockIssueCode.mockResolvedValue('the-code')
})

describe('module export shape', () => {
  it('every export is a function (use server contract)', async () => {
    const mod = await import('@/server/actions/oauth-consent')
    for (const [name, value] of Object.entries(mod)) {
      expect(typeof value, `export "${name}" must be a function`).toBe('function')
    }
  })
})

describe('decideAuthorization: Allow', () => {
  it('upserts the grant, issues a code and answers the redirect with code, state and iss', async () => {
    const result = await allow()
    expect(mockUpsertGrant).toHaveBeenCalledWith({
      userId: 'user-1',
      clientId: 'dcr_abc',
      clientName: 'Claude',
      redirectHost: 'claude.ai',
      scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
    })
    expect(mockIssueCode).toHaveBeenCalledWith({
      grantId: 'grant-1',
      clientId: 'dcr_abc',
      redirectUri: REDIRECT,
      codeChallenge: CHALLENGE,
      resource: `${ORIGIN}/api/mcp`,
      scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
    })
    expect(result).toEqual({
      redirectTo: `${REDIRECT}?code=the-code&state=st-123&iss=${encodeURIComponent(ORIGIN)}`,
    })
    expectCookieCleared()
  })

  it('grants only the ticked scopes, and always cybond.read (Q3)', async () => {
    await allow(['cybond.checkins'])
    expect(mockUpsertGrant.mock.lastCall?.[0].scopes).toEqual(['cybond.read', 'cybond.checkins'])
    expect(mockIssueCode.mock.lastCall?.[0].scopes).toEqual(['cybond.read', 'cybond.checkins'])
  })

  it('grants cybond.read when nothing is ticked', async () => {
    await allow([])
    expect(mockUpsertGrant.mock.lastCall?.[0].scopes).toEqual(['cybond.read'])
  })

  it('refuses a scope the app never asked for', async () => {
    ticket = newConsentTicket(
      { ...freshTicket(), scopes: ['cybond.read'] },
      'user-1',
      Math.floor(Date.now() / 1000),
    )
    withCookie(sealConsent(ticket, KEY))
    expect(await allow(['cybond.write'])).toEqual(INVALID)
    expect(mockIssueCode).not.toHaveBeenCalled()
  })

  it('issues no code while the plan is inactive, and keeps the cookie for Cancel', async () => {
    vi.mocked(auth).mockResolvedValueOnce({ user: { id: 'user-1', plan: null } } as never)
    expect(await allow()).toEqual({ error: 'Connecting apps needs a Cybond plan.' })
    expect(mockUpsertGrant).not.toHaveBeenCalled()
    expect(mockIssueCode).not.toHaveBeenCalled()
    expect(cookieJar.set).not.toHaveBeenCalled()
  })
})

describe('decideAuthorization: Deny', () => {
  it('answers access_denied with state and iss, writes nothing and clears the cookie', async () => {
    const result = await decideAuthorization({ decision: 'deny', nonce: ticket.nonce, scopes: [] })
    expect(result).toEqual({
      redirectTo: `${REDIRECT}?error=access_denied&state=st-123&iss=${encodeURIComponent(ORIGIN)}`,
    })
    expect(mockUpsertGrant).not.toHaveBeenCalled()
    expect(mockIssueCode).not.toHaveBeenCalled()
    expectCookieCleared()
  })

  it('lets a person with an inactive plan cancel', async () => {
    vi.mocked(auth).mockResolvedValueOnce({ user: { id: 'user-1', plan: null } } as never)
    const result = await decideAuthorization({ decision: 'deny', nonce: ticket.nonce, scopes: [] })
    expect(result).toHaveProperty('redirectTo')
  })
})

describe('decideAuthorization: consent CSRF and cookie checks', () => {
  it('refuses without a session, before the limiter or the cookie', async () => {
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    expect(await allow()).toEqual({ error: 'Unauthorized' })
    expect(mockLimit).not.toHaveBeenCalled()
    expect(cookieJar.get).not.toHaveBeenCalled()
  })

  it('refuses a cookie issued to another user (other-user cookie)', async () => {
    withCookie(sealConsent(freshTicket('user-2'), KEY))
    expect(await allow()).toEqual(INVALID)
    expect(mockIssueCode).not.toHaveBeenCalled()
  })

  // A tab left open on the first person's page, after the browser changed hands.
  it.each([
    ['their request is not opened again', () => sealConsent(ticket, KEY)],
    ['the same request is open for them', () => sealConsent(freshTicket('user-2'), KEY)],
  ])('refuses Allow on a page shown to the person before: %s', async (_name, cookie) => {
    const shownToFirst = ticket.nonce
    withCookie(cookie())
    vi.mocked(auth).mockResolvedValueOnce({ user: { id: 'user-2', plan: 'starter' } } as never)

    expect(await allow(['cybond.write'], shownToFirst)).toEqual(INVALID)
    expect(mockUpsertGrant).not.toHaveBeenCalled()
    expect(mockIssueCode).not.toHaveBeenCalled()
  })

  it('refuses a tampered cookie (cookie tamper)', async () => {
    const [body, mac] = sealConsent(ticket, KEY).split('.')
    const forged = Buffer.from(
      Buffer.from(body!, 'base64url').toString().replace(CHALLENGE, 'A'.repeat(43)),
    ).toString('base64url')
    withCookie(`${forged}.${mac}`)
    expect(await allow()).toEqual(INVALID)
    expect(mockIssueCode).not.toHaveBeenCalled()
  })

  it('refuses a cookie signed with another key', async () => {
    withCookie(sealConsent(ticket, consentKey('another-secret-that-is-at-least-32-chars')))
    expect(await allow()).toEqual(INVALID)
  })

  it('refuses without the cookie (a cross-site POST carries none)', async () => {
    withCookie(undefined)
    expect(await allow()).toEqual(INVALID)
    expect(mockUpsertGrant).not.toHaveBeenCalled()
  })

  it('refuses a wrong form nonce (consent CSRF)', async () => {
    expect(await allow(['cybond.write'], 'not-the-nonce')).toEqual(INVALID)
    expect(mockIssueCode).not.toHaveBeenCalled()
    expect(
      await decideAuthorization({ decision: 'deny', nonce: 'not-the-nonce', scopes: [] }),
    ).toEqual(INVALID)
  })

  it('refuses when the client is gone or no longer registers the redirect URI', async () => {
    mockFindClient.mockResolvedValueOnce(null)
    expect(await allow()).toEqual(INVALID)
    mockFindClient.mockResolvedValueOnce({ ...CLIENT, redirectUris: ['https://claude.ai/x'] })
    expect(await allow()).toEqual(INVALID)
    expect(mockIssueCode).not.toHaveBeenCalled()
  })

  it.each([
    ['not an object', 'allow'],
    ['an unknown decision', { decision: 'maybe', nonce: 'n', scopes: [] }],
    [
      'an extra field (no userId may ride in)',
      { decision: 'allow', nonce: 'n', scopes: [], userId: 'u' },
    ],
    ['too many scopes', { decision: 'allow', nonce: 'n', scopes: ['a', 'b', 'c', 'd'] }],
  ])('refuses input that is %s', async (_name, raw) => {
    expect(await decideAuthorization(raw)).toEqual(INVALID)
    expect(mockIssueCode).not.toHaveBeenCalled()
  })

  it.each([
    ['limited', { error: 'Too many requests' }],
    ['unavailable', { error: 'Service unavailable, try again' }],
  ] as const)('limiter %s: refused before the cookie is read', async (outcome, answer) => {
    mockLimit.mockResolvedValueOnce(outcome)
    expect(await allow()).toEqual(answer)
    expect(mockLimit).toHaveBeenCalledWith('user-1')
    expect(cookieJar.get).not.toHaveBeenCalled()
  })
})

describe('decideAuthorization: the browser extension (#841)', () => {
  beforeEach(() => {
    ticket = newConsentTicket(
      {
        ...freshTicket(),
        clientId: EXTENSION_CLIENT_ID,
        redirectUri: EXTENSION_REDIRECT_URI,
        scopes: ['blocker:read'],
        resource: BLOCKER_RESOURCE,
      },
      'user-1',
      Math.floor(Date.now() / 1000),
    )
    withCookie(sealConsent(ticket, KEY))
  })

  it.each([[[]], [['blocker:read']]])('grants blocker:read alone, ticked %j', async (scopes) => {
    const result = await allow(scopes)
    expect(mockUpsertGrant.mock.lastCall?.[0]).toMatchObject({
      clientId: EXTENSION_CLIENT_ID,
      clientName: 'Cybond Site Blocker',
      scopes: ['blocker:read'],
    })
    expect(mockIssueCode.mock.lastCall?.[0]).toMatchObject({
      redirectUri: EXTENSION_REDIRECT_URI,
      resource: BLOCKER_RESOURCE,
      scopes: ['blocker:read'],
    })
    expect(result).toHaveProperty('redirectTo', expect.stringContaining(EXTENSION_REDIRECT_URI))
  })

  it('stores the client before the grant that points at it', async () => {
    await allow([])
    expect(mockKeepClient).toHaveBeenCalledExactlyOnceWith(EXTENSION_CLIENT)
    expect(mockKeepClient.mock.invocationCallOrder[0]).toBeLessThan(
      mockUpsertGrant.mock.invocationCallOrder[0]!,
    )
  })

  it('refuses a calendar scope the request never held', async () => {
    expect(await allow(['cybond.read'])).toEqual(INVALID)
    expect(mockUpsertGrant).not.toHaveBeenCalled()
  })

  it('stores nothing when the person cancels, or for any other client', async () => {
    await decideAuthorization({ decision: 'deny', nonce: ticket.nonce, scopes: [] })
    ticket = freshTicket()
    withCookie(sealConsent(ticket, KEY))
    await allow()
    expect(mockKeepClient).not.toHaveBeenCalled()
  })
})

describe('decideAuthorization: the phone app', () => {
  beforeEach(() => {
    ticket = newConsentTicket(
      {
        ...freshTicket(),
        clientId: APP_CLIENT_ID,
        redirectUri: APP_REDIRECT_URI,
        scopes: ['app:use'],
        resource: API_RESOURCE,
      },
      'user-1',
      Math.floor(Date.now() / 1000),
    )
    withCookie(sealConsent(ticket, KEY))
  })

  it.each([null, 'starter'])('grants app:use alone on the plan %s', async (plan) => {
    vi.mocked(auth).mockResolvedValueOnce({ user: { id: 'user-1', plan } } as never)
    const result = await allow([])
    expect(mockKeepClient).toHaveBeenCalledExactlyOnceWith(APP_CLIENT)
    expect(mockUpsertGrant).toHaveBeenCalledExactlyOnceWith({
      userId: 'user-1',
      clientId: APP_CLIENT_ID,
      clientName: 'Cybond phone app',
      redirectHost: 'dev.crawfordyoung.cybond',
      scopes: ['app:use'],
    })
    expect(mockIssueCode.mock.lastCall?.[0]).toMatchObject({
      redirectUri: APP_REDIRECT_URI,
      resource: API_RESOURCE,
      scopes: ['app:use'],
    })
    expect(result).toEqual({
      redirectTo: `${APP_REDIRECT_URI}?code=the-code&state=st-123&iss=${encodeURIComponent(ORIGIN)}`,
    })
  })

  it('refuses a calendar scope the request never held', async () => {
    expect(await allow(['cybond.read'])).toEqual(INVALID)
    expect(mockUpsertGrant).not.toHaveBeenCalled()
  })
})

describe('decideAuthorization: the extension on an inactive plan', () => {
  it('still needs a plan', async () => {
    ticket = newConsentTicket(
      {
        ...freshTicket(),
        clientId: EXTENSION_CLIENT_ID,
        redirectUri: EXTENSION_REDIRECT_URI,
        scopes: ['blocker:read'],
        resource: BLOCKER_RESOURCE,
      },
      'user-1',
      Math.floor(Date.now() / 1000),
    )
    withCookie(sealConsent(ticket, KEY))
    vi.mocked(auth).mockResolvedValueOnce({ user: { id: 'user-1', plan: null } } as never)
    expect(await allow([])).toEqual({ error: 'Connecting apps needs a Cybond plan.' })
    expect(mockUpsertGrant).not.toHaveBeenCalled()
  })
})
