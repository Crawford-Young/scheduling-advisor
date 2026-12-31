// @vitest-environment node
// Node, not happy-dom: a browser Response hides Set-Cookie, which these tests read.
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { loginCallbackTarget } from '@/lib/login-callback'
import {
  handleAuthorize,
  MAX_STATE_LENGTH,
  switchAccountPath,
  type AuthorizeDeps,
} from './authorize'
import { CONSENT_COOKIE, consentKey, openConsent, type ConsentTicket } from './consent-cookie'
import { API_RESOURCE, BLOCKER_RESOURCE } from './config'
import { APP_CLIENT, APP_CLIENT_ID, APP_REDIRECT_URI } from './app-client'
import { EXTENSION_CLIENT, EXTENSION_CLIENT_ID, EXTENSION_REDIRECT_URI } from './extension-client'
import type { OAuthClient } from './store'

// GET /oauth/authorize (cybond-specs#37, design note §2.3, §10, §11). The order
// is fixed: client and redirect URI first, and while either is unproven the
// answer is an error PAGE with no Location header (never a redirect to an
// unvalidated URI). After that every error redirects to the registered URI
// with error, state and iss. Then sign-in, the limiter, and the cookie.

const ORIGIN = 'https://cybond.crawfordyoung.dev'
const RESOURCE = `${ORIGIN}/api/mcp`
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
const KEY = consentKey('a-test-secret-that-is-at-least-32-characters')
const NOW = 1_800_000_000

const CLIENT: OAuthClient = {
  id: 'dcr_abc',
  kind: 'dcr',
  clientName: 'Claude',
  redirectUris: [REDIRECT, 'http://127.0.0.1:33418/callback'],
  clientUri: null,
  metadataExpiresAt: null,
}

const resolveClient = vi.fn<AuthorizeDeps['resolveClient']>()
const sessionUserId = vi.fn<AuthorizeDeps['sessionUserId']>()
const rateLimit = vi.fn<AuthorizeDeps['rateLimit']>()

const deps: AuthorizeDeps = {
  resolveClient,
  sessionUserId,
  rateLimit,
  consentKey: KEY,
  nowSeconds: () => NOW,
}

const VALID: Record<string, string> = {
  response_type: 'code',
  client_id: 'dcr_abc',
  redirect_uri: REDIRECT,
  code_challenge: CHALLENGE,
  code_challenge_method: 'S256',
  state: 'st-123',
  scope: 'cybond.read cybond.write',
  resource: RESOURCE,
}

function authorizeUrl(params: Record<string, string | undefined>, extra = ''): URL {
  const query = new URLSearchParams()
  for (const [name, value] of Object.entries(params)) {
    if (value !== undefined) query.append(name, value)
  }
  return new URL(`${ORIGIN}/oauth/authorize?${query.toString()}${extra}`)
}

function withParams(overrides: Record<string, string | undefined>): URL {
  return authorizeUrl({ ...VALID, ...overrides })
}

function locationOf(response: Response): URL {
  return new URL(response.headers.get('location')!)
}

/**
 * A Location on this host, resolved as the browser does: against the URL it
 * requested, which the server never reads.
 */
function hostLocationOf(response: Response, requested: URL = withParams({})): URL {
  return new URL(response.headers.get('location')!, requested)
}

beforeEach(() => {
  vi.clearAllMocks()
  resolveClient.mockResolvedValue(CLIENT)
  sessionUserId.mockResolvedValue('user-1')
  rateLimit.mockResolvedValue('ok')
})

describe('open redirect: an unproven client or redirect URI gets an error page', () => {
  it.each([
    ['no client_id', { client_id: undefined }],
    ['an unknown client', { client_id: 'dcr_unknown' }],
    ['no redirect_uri', { redirect_uri: undefined }],
    ['an unregistered redirect_uri', { redirect_uri: 'https://evil.example/cb' }],
    ['a prefix of a registered URI', { redirect_uri: 'https://claude.ai/api/mcp' }],
    ['a registered URI plus a path', { redirect_uri: `${REDIRECT}/x` }],
    ['a registered URI plus a query', { redirect_uri: `${REDIRECT}?x=1` }],
    ['a case variant of a registered URI', { redirect_uri: REDIRECT.toUpperCase() }],
    ['an overlong client_id', { client_id: `https://x.example/${'a'.repeat(2048)}` }],
  ])('%s: 400 HTML, no Location header', async (_name, overrides) => {
    resolveClient.mockImplementation(async (id) => (id === 'dcr_abc' ? CLIENT : null))
    const response = await handleAuthorize(withParams(overrides), deps)
    expect(response.status).toBe(400)
    expect(response.headers.get('location')).toBeNull()
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toContain("Can't connect this app")
  })

  it('looks up a client_id of 255 characters, never one of 256 (oauth_clients_id_length)', async () => {
    const base = 'https://x.example/'
    await handleAuthorize(
      withParams({ client_id: `${base}${'a'.repeat(255 - base.length)}` }),
      deps,
    )
    expect(resolveClient).toHaveBeenCalledOnce()
    const response = await handleAuthorize(
      withParams({ client_id: `${base}${'a'.repeat(256 - base.length)}` }),
      deps,
    )
    expect(response.status).toBe(400)
    expect(resolveClient).toHaveBeenCalledOnce()
  })

  it('does not look up a client it was given twice, and shows the page', async () => {
    const url = authorizeUrl(VALID, '&client_id=dcr_other')
    const response = await handleAuthorize(url, deps)
    expect(response.status).toBe(400)
    expect(response.headers.get('location')).toBeNull()
    expect(resolveClient).not.toHaveBeenCalled()
  })

  it('shows the page for a repeated redirect_uri', async () => {
    const url = authorizeUrl(VALID, `&redirect_uri=${encodeURIComponent(REDIRECT)}`)
    const response = await handleAuthorize(url, deps)
    expect(response.status).toBe(400)
    expect(response.headers.get('location')).toBeNull()
  })

  it('never echoes request input into the page', async () => {
    resolveClient.mockResolvedValue(null)
    const response = await handleAuthorize(
      withParams({ client_id: '<script>alert(1)</script>' }),
      deps,
    )
    expect(await response.text()).not.toContain('<script>alert')
  })

  it('refuses a registered URI that no longer passes the redirect rules', async () => {
    const bad = 'javascript:alert(1)'
    resolveClient.mockResolvedValue({ ...CLIENT, redirectUris: [bad] })
    const response = await handleAuthorize(withParams({ redirect_uri: bad }), deps)
    expect(response.status).toBe(400)
    expect(response.headers.get('location')).toBeNull()
  })

  it('checks the client before the session (a signed-out visitor sees the page)', async () => {
    resolveClient.mockResolvedValue(null)
    sessionUserId.mockResolvedValue(null)
    const response = await handleAuthorize(withParams({}), deps)
    expect(response.status).toBe(400)
    expect(sessionUserId).not.toHaveBeenCalled()
  })
})

describe('after the redirect is proven, errors go back to it with state and iss', () => {
  it.each([
    ['no response_type', { response_type: undefined }, 'invalid_request'],
    ['response_type=token', { response_type: 'token' }, 'unsupported_response_type'],
    ['no code_challenge_method', { code_challenge_method: undefined }, 'invalid_request'],
    ['code_challenge_method=plain', { code_challenge_method: 'plain' }, 'invalid_request'],
    ['code_challenge_method=s256', { code_challenge_method: 's256' }, 'invalid_request'],
    ['no code_challenge', { code_challenge: undefined }, 'invalid_request'],
    ['a short code_challenge', { code_challenge: CHALLENGE.slice(1) }, 'invalid_request'],
    ['an unknown scope', { scope: 'cybond.read cybond.admin' }, 'invalid_scope'],
    ['another resource', { resource: 'https://evil.example/api/mcp' }, 'invalid_target'],
    ['a resource with a trailing slash', { resource: `${RESOURCE}/` }, 'invalid_target'],
    ['a resource that is not a URL', { resource: 'mcp' }, 'invalid_target'],
  ])('%s → %s', async (_name, overrides, error) => {
    const response = await handleAuthorize(withParams(overrides), deps)
    expect(response.status).toBe(303)
    const location = locationOf(response)
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT)
    expect(location.searchParams.get('error')).toBe(error)
    expect(location.searchParams.get('state')).toBe('st-123')
    expect(location.searchParams.get('iss')).toBe(ORIGIN)
    expect(location.searchParams.get('code')).toBeNull()
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  it('refuses a repeated parameter as invalid_request (RFC 6749 §3.1)', async () => {
    const response = await handleAuthorize(authorizeUrl(VALID, '&scope=cybond.read'), deps)
    expect(locationOf(response).searchParams.get('error')).toBe('invalid_request')
  })

  it('omits a repeated state rather than choosing one', async () => {
    const response = await handleAuthorize(authorizeUrl(VALID, '&state=other'), deps)
    const location = locationOf(response)
    expect(location.searchParams.get('error')).toBe('invalid_request')
    expect(location.searchParams.has('state')).toBe(false)
  })

  it.each([
    ['too long', 'a'.repeat(MAX_STATE_LENGTH + 1)],
    ['a control character', 'a\u0001b'],
    ['a non-ASCII character', 'é'],
    ['empty', ''],
  ])('refuses a state that is %s, without echoing it', async (_name, state) => {
    const response = await handleAuthorize(withParams({ state }), deps)
    const location = locationOf(response)
    expect(location.searchParams.get('error')).toBe('invalid_request')
    expect(location.searchParams.has('state')).toBe(false)
  })

  it('keeps a query the registered redirect URI already has', async () => {
    const withQuery = 'https://client.example/cb?tenant=7'
    resolveClient.mockResolvedValue({ ...CLIENT, redirectUris: [withQuery] })
    const response = await handleAuthorize(
      withParams({ redirect_uri: withQuery, response_type: 'token' }),
      deps,
    )
    const location = locationOf(response)
    expect(location.searchParams.get('tenant')).toBe('7')
    expect(location.searchParams.get('error')).toBe('unsupported_response_type')
  })

  it('validates before the session: a signed-out bad request still goes back', async () => {
    sessionUserId.mockResolvedValue(null)
    const response = await handleAuthorize(withParams({ response_type: 'token' }), deps)
    expect(locationOf(response).origin).toBe('https://claude.ai')
    expect(sessionUserId).not.toHaveBeenCalled()
  })
})

describe('Location origin', () => {
  // A Location on this host is a bare path: it names no host at all, so a
  // forged Host header cannot steer it, and it stays on whichever origin the
  // browser is on (the issuer in production, localhost in dev and e2e), the
  // one the `__Host-` consent cookie was set for.
  const foreign = (): URL => {
    const url = withParams({})
    return new URL(`https://attacker.example${url.pathname}${url.search}`)
  }

  it('sends a signed-out person to /login on this host, never a named one', async () => {
    sessionUserId.mockResolvedValue(null)
    const location = (await handleAuthorize(foreign(), deps)).headers.get('location')!
    expect(location.startsWith('/login?')).toBe(true)
    expect(location).not.toContain('attacker.example')
  })

  it('sends a signed-in person to /oauth/consent on this host, never a named one', async () => {
    const response = await handleAuthorize(foreign(), deps)
    expect(response.headers.get('location')).toBe('/oauth/consent')
  })
})

describe('signed out', () => {
  it('sends the person to /login with a callbackUrl back to this request', async () => {
    sessionUserId.mockResolvedValue(null)
    const response = await handleAuthorize(withParams({}), deps)
    expect(response.status).toBe(303)
    const location = hostLocationOf(response)
    expect(location.origin).toBe(ORIGIN)
    expect(location.pathname).toBe('/login')
    const back = location.searchParams.get('callbackUrl')!
    expect(back.startsWith('/oauth/authorize?')).toBe(true)
    // Re-serialised, so `/`, `:` and `\` are percent-encoded: no `//`, no backslash.
    expect(back).not.toContain('//')
    expect(back).not.toContain('\\')
    expect(Object.fromEntries(new URL(back, ORIGIN).searchParams)).toEqual(VALID)
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(rateLimit).not.toHaveBeenCalled()
  })
})

describe('switchAccountPath', () => {
  function ticketOf(response: Response): ConsentTicket {
    const cookie = response.headers.get('set-cookie')!
    const value = cookie.slice(`${CONSENT_COOKIE}=`.length, cookie.indexOf(';'))
    return openConsent(value, KEY, NOW)!
  }

  const REQUESTS: readonly (readonly [string, OAuthClient, Record<string, string | undefined>])[] =
    [
      ['a registered client', CLIENT, {}],
      [
        'no state, scope or resource',
        CLIENT,
        { state: undefined, scope: undefined, resource: undefined },
      ],
      ['a state full of URL syntax', CLIENT, { state: 'a&b=c#d?e//f\\g%2F h+i' }],
      [
        'the phone app',
        APP_CLIENT,
        {
          client_id: APP_CLIENT_ID,
          redirect_uri: APP_REDIRECT_URI,
          scope: 'app:use',
          resource: API_RESOURCE,
        },
      ],
      [
        'the browser extension',
        EXTENSION_CLIENT,
        {
          client_id: EXTENSION_CLIENT_ID,
          redirect_uri: EXTENSION_REDIRECT_URI,
          scope: 'blocker:read',
          resource: BLOCKER_RESOURCE,
        },
      ],
    ]

  it.each(REQUESTS)(
    'brings the next person to the same request: %s',
    async (_name, client, over) => {
      resolveClient.mockResolvedValue(client)
      const first = ticketOf(await handleAuthorize(withParams(over), deps))

      const login = new URL(switchAccountPath(first), ORIGIN)
      expect(login.origin).toBe(ORIGIN)
      expect(login.pathname).toBe('/login')
      const back = login.searchParams.get('callbackUrl')!
      // The login page honours it as it stands: anything it refuses lands on `/`.
      expect(loginCallbackTarget(back)).toBe(back)

      sessionUserId.mockResolvedValue('user-2')
      const second = ticketOf(await handleAuthorize(new URL(back, ORIGIN), deps))
      const { nonce: firstNonce, ...asked } = first
      const { nonce: secondNonce, ...askedAgain } = second
      expect(askedAgain).toEqual({ ...asked, userId: 'user-2' })
      expect(secondNonce).not.toBe(firstNonce)
    },
  )

  it('carries the request alone: not the person, the nonce or the expiry', async () => {
    const ticket = ticketOf(await handleAuthorize(withParams({}), deps))
    const login = new URL(switchAccountPath(ticket), ORIGIN)
    expect([...login.searchParams.keys()].sort()).toEqual(['account', 'callbackUrl'])
    const back = new URL(login.searchParams.get('callbackUrl')!, ORIGIN)
    expect(back.pathname).toBe('/oauth/authorize')
    expect(Object.fromEntries(back.searchParams)).toEqual(VALID)
  })

  it('has the login page ask which Google account to use', async () => {
    const ticket = ticketOf(await handleAuthorize(withParams({}), deps))
    expect(new URL(switchAccountPath(ticket), ORIGIN).searchParams.get('account')).toBe('choose')
  })
})

describe('signed in', () => {
  it('writes the signed cookie bound to the user and sends them to consent', async () => {
    const response = await handleAuthorize(withParams({}), deps)
    expect(response.status).toBe(303)
    expect(response.headers.get('location')).toBe('/oauth/consent')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const cookie = response.headers.get('set-cookie')!
    expect(cookie).toMatch(
      new RegExp(`^${CONSENT_COOKIE}=[^;]+; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax$`),
    )
    const value = cookie.slice(`${CONSENT_COOKIE}=`.length, cookie.indexOf(';'))
    expect(openConsent(value, KEY, NOW)).toMatchObject({
      userId: 'user-1',
      clientId: 'dcr_abc',
      redirectUri: REDIRECT,
      codeChallenge: CHALLENGE,
      scopes: ['cybond.read', 'cybond.write'],
      resource: RESOURCE,
      state: 'st-123',
      expiresAt: NOW + 600,
    })
    expect(rateLimit).toHaveBeenCalledOnce()
  })

  // A cross-site page can navigate a signed-in person here at will: the GET
  // must never spend their per-user bucket, which the consent POST holds.
  it('limits the page without naming the user: the per-user bucket is not spent here', async () => {
    await handleAuthorize(withParams({}), deps)
    expect(rateLimit.mock.calls).toEqual([[]])
  })

  it('asks for all three scopes when scope is absent, and the MCP resource when resource is', async () => {
    const response = await handleAuthorize(
      withParams({ scope: undefined, resource: undefined, state: undefined }),
      deps,
    )
    const cookie = response.headers.get('set-cookie')!
    const value = cookie.slice(`${CONSENT_COOKIE}=`.length, cookie.indexOf(';'))
    expect(openConsent(value, KEY, NOW)).toMatchObject({
      scopes: ['cybond.read', 'cybond.write', 'cybond.checkins'],
      resource: RESOURCE,
      state: null,
    })
  })

  it('accepts the resource with scheme and host in another case', async () => {
    const response = await handleAuthorize(
      withParams({ resource: 'HTTPS://CYBOND.crawfordyoung.dev/api/mcp' }),
      deps,
    )
    expect(hostLocationOf(response).pathname).toBe('/oauth/consent')
  })

  it('accepts a loopback redirect the client registered', async () => {
    const response = await handleAuthorize(
      withParams({ redirect_uri: 'http://127.0.0.1:33418/callback' }),
      deps,
    )
    expect(hostLocationOf(response).pathname).toBe('/oauth/consent')
  })

  it.each([
    ['limited', 429],
    ['unavailable', 503],
  ] as const)('limiter %s: an error page, no cookie, no redirect', async (outcome, status) => {
    rateLimit.mockResolvedValue(outcome)
    const response = await handleAuthorize(withParams({}), deps)
    expect(response.status).toBe(status)
    expect(response.headers.get('location')).toBeNull()
    expect(response.headers.get('set-cookie')).toBeNull()
  })

  it('refuses a request too large for the cookie, back to the client', async () => {
    const long = `https://claude.ai/${'a'.repeat(2000)}`
    resolveClient.mockResolvedValue({
      ...CLIENT,
      id: `https://claude.ai/${'c'.repeat(237)}`,
      redirectUris: [long],
    })
    const response = await handleAuthorize(
      withParams({
        client_id: `https://claude.ai/${'c'.repeat(237)}`,
        redirect_uri: long,
        state: 's'.repeat(MAX_STATE_LENGTH),
      }),
      deps,
    )
    expect(response.headers.get('set-cookie')).toBeNull()
    expect(locationOf(response).searchParams.get('error')).toBe('invalid_request')
  })
})

describe('the browser extension (#841)', () => {
  const BLOCKER_VALID: Record<string, string> = {
    ...VALID,
    client_id: EXTENSION_CLIENT_ID,
    redirect_uri: EXTENSION_REDIRECT_URI,
    scope: 'blocker:read',
    resource: BLOCKER_RESOURCE,
  }
  const ticketOf = (response: Response) => {
    const value = /=([^;]+);/.exec(response.headers.get('set-cookie')!)?.[1]
    return openConsent(value, KEY, NOW)
  }

  beforeEach(() => {
    resolveClient.mockResolvedValue(EXTENSION_CLIENT)
  })

  it.each([
    ['named', BLOCKER_RESOURCE],
    ['left out', undefined],
  ])('asks consent for blocker:read alone, on its own resource (%s)', async (_name, resource) => {
    const response = await handleAuthorize(authorizeUrl({ ...BLOCKER_VALID, resource }), deps)
    expect(response.headers.get('location')).toBe('/oauth/consent')
    expect(ticketOf(response)).toMatchObject({
      clientId: EXTENSION_CLIENT_ID,
      redirectUri: EXTENSION_REDIRECT_URI,
      scopes: ['blocker:read'],
      resource: BLOCKER_RESOURCE,
    })
  })

  it.each([
    ['no scope', { scope: undefined }, 'invalid_scope'],
    ['a calendar scope', { scope: 'cybond.read' }, 'invalid_scope'],
    ['both kinds', { scope: 'blocker:read cybond.read' }, 'invalid_scope'],
    ['the calendar resource', { resource: RESOURCE }, 'invalid_target'],
    ['no PKCE', { code_challenge: undefined }, 'invalid_request'],
    ['plain PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
  ])('refuses the extension %s', async (_name, change, error) => {
    const response = await handleAuthorize(authorizeUrl({ ...BLOCKER_VALID, ...change }), deps)
    expect(locationOf(response).searchParams.get('error')).toBe(error)
    expect(response.headers.has('set-cookie')).toBe(false)
  })

  it.each([
    ['blocker:read', { scope: 'blocker:read' }, 'invalid_scope'],
    ['both kinds', { scope: 'cybond.read blocker:read' }, 'invalid_scope'],
    ['the site blocking resource', { resource: BLOCKER_RESOURCE }, 'invalid_target'],
  ])('refuses any other client %s', async (_name, change, error) => {
    resolveClient.mockResolvedValue(CLIENT)
    const response = await handleAuthorize(withParams(change), deps)
    expect(locationOf(response).searchParams.get('error')).toBe(error)
    expect(response.headers.has('set-cookie')).toBe(false)
  })

  it('never sends another client to the extension, even with the redirect on its row', async () => {
    resolveClient.mockResolvedValue({ ...CLIENT, redirectUris: [EXTENSION_REDIRECT_URI] })
    const response = await handleAuthorize(
      withParams({ redirect_uri: EXTENSION_REDIRECT_URI }),
      deps,
    )
    expect(response.status).toBe(400)
    expect(response.headers.has('location')).toBe(false)
  })
})

describe('the phone app', () => {
  const APP_VALID: Record<string, string> = {
    ...VALID,
    client_id: APP_CLIENT_ID,
    redirect_uri: APP_REDIRECT_URI,
    scope: 'app:use',
    resource: API_RESOURCE,
  }

  beforeEach(() => {
    resolveClient.mockResolvedValue(APP_CLIENT)
  })

  it('asks consent for app:use alone, on /api/v1', async () => {
    const response = await handleAuthorize(authorizeUrl(APP_VALID), deps)
    expect(response.headers.get('location')).toBe('/oauth/consent')
    const value = /=([^;]+);/.exec(response.headers.get('set-cookie')!)?.[1]
    expect(openConsent(value, KEY, NOW)).toMatchObject({
      clientId: APP_CLIENT_ID,
      redirectUri: APP_REDIRECT_URI,
      scopes: ['app:use'],
      resource: API_RESOURCE,
    })
  })

  it.each([
    ['no scope', { scope: undefined }, 'invalid_scope'],
    ['a calendar scope', { scope: 'cybond.read' }, 'invalid_scope'],
    ['the extension’s scope', { scope: 'blocker:read' }, 'invalid_scope'],
    ['the calendar resource', { resource: RESOURCE }, 'invalid_target'],
    ['no PKCE', { code_challenge: undefined }, 'invalid_request'],
    ['plain PKCE', { code_challenge_method: 'plain' }, 'invalid_request'],
  ])('refuses it %s, back in the app', async (_name, change, error) => {
    const response = await handleAuthorize(authorizeUrl({ ...APP_VALID, ...change }), deps)
    const location = response.headers.get('location')!
    expect(location.startsWith(`${APP_REDIRECT_URI}?error=${error}&`)).toBe(true)
    expect(response.headers.has('set-cookie')).toBe(false)
  })

  it.each([
    'dev.crawfordyoung.cybond://oauth/callback',
    'dev.crawfordyoung.cybond:/oauth/callback/',
    'https://app.example/cb',
    EXTENSION_REDIRECT_URI,
  ])('never sends it to %s', async (redirect_uri) => {
    const response = await handleAuthorize(authorizeUrl({ ...APP_VALID, redirect_uri }), deps)
    expect(response.status).toBe(400)
    expect(response.headers.has('location')).toBe(false)
  })

  it.each([
    ['app:use', { scope: 'app:use' }, 'invalid_scope'],
    ['/api/v1', { resource: API_RESOURCE }, 'invalid_target'],
  ])('refuses any other client %s', async (_name, change, error) => {
    resolveClient.mockResolvedValue(CLIENT)
    const response = await handleAuthorize(withParams(change), deps)
    expect(locationOf(response).searchParams.get('error')).toBe(error)
  })

  it('never sends another client to it, even with the redirect on its row', async () => {
    resolveClient.mockResolvedValue({ ...CLIENT, redirectUris: [APP_REDIRECT_URI] })
    const response = await handleAuthorize(withParams({ redirect_uri: APP_REDIRECT_URI }), deps)
    expect(response.status).toBe(400)
    expect(response.headers.has('location')).toBe(false)
  })
})
