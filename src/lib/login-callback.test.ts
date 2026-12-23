import { describe, expect, it, vi } from 'vitest'

import {
  confirmPath,
  DEFAULT_LOGIN_REDIRECT,
  HTTP_UNAUTHORIZED,
  isSignedOutActionError,
  LOGIN_PATH,
  loginCallbackTarget,
  loginPath,
  redirectToLogin,
  SIGNED_OUT_ACTION_MESSAGE,
  verifyPath,
  withoutConfirmed,
} from './login-callback'

// Open-redirect defence (cybond-specs#37, design note §10, §11 "Open
// redirect"; widened in #461): `/login?callbackUrl=` is honoured ONLY for a
// same-origin relative path to a page. Everything else signs in to the home
// page.

const AUTHORIZE = '/oauth/authorize?response_type=code&client_id=dcr_abc&state=xyz'
const GOAL_ID = '7d1f0c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'
const ORIGIN = 'https://cybond.crawfordyoung.dev'

/** What `/login` reads back out of a path `loginPath` built. */
function callbackOf(path: string): string | null {
  return new URL(path, ORIGIN).searchParams.get('callbackUrl')
}

describe('loginCallbackTarget', () => {
  it('honours a relative /oauth/authorize URL with a query', () => {
    expect(loginCallbackTarget(AUTHORIZE)).toBe(AUTHORIZE)
  })

  it('honours percent-encoded redirect URIs inside the query', () => {
    const url = '/oauth/authorize?redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=s'
    expect(loginCallbackTarget(url)).toBe(url)
  })

  it.each([
    ['the home page', '/'],
    ['an app page', '/calendar'],
    ['an app page with a query', '/calendar?view=week&date=2026-12-10'],
    ['a conversation', '/chat/abc123'],
    ['a nested page', `/goals/${GOAL_ID}/edit`],
    ['a session page', `/sessions/${GOAL_ID}`],
    ['a profile preview', '/u/some_one?as=friend'],
    ['the consent page', '/oauth/consent?client_id=dcr_abc&redirect_uri=https%3A%2F%2Fa.example'],
    ['the authorize path with no query', '/oauth/authorize'],
    ['a page whose name only starts like the API root', '/apiary'],
    ['a page whose name only starts like the login page', '/login-help'],
    ['an empty query', '/calendar?'],
  ])('honours %s', (_name, raw) => {
    expect(loginCallbackTarget(raw)).toBe(raw)
  })

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['an array of values', [AUTHORIZE, AUTHORIZE]],
    ['a path with no leading slash', 'calendar'],
    ['a query alone', '?view=week'],
    ['an absolute https URL', 'https://evil.example/oauth/authorize?x=1'],
    ['an absolute URL to this site', 'https://cybond.crawfordyoung.dev/oauth/authorize?x=1'],
    ['a protocol-relative URL', '//evil.example/oauth/authorize?x=1'],
    ['a protocol-relative URL with three slashes', '///evil.example'],
    ['a double slash later in the path', '/calendar//evil.example'],
    ['a backslash host', '/\\evil.example/oauth/authorize?x=1'],
    ['a backslash in the query', '/oauth/authorize?x=\\\\evil.example'],
    ['an encoded backslash host', '/%5Cevil.example'],
    ['an encoded slash host', '/%2Fevil.example'],
    ['a double slash in the query', '/oauth/authorize?redirect_uri=https://evil.example'],
    ['a javascript: URL', 'javascript:alert(1)//oauth/authorize?'],
    ['a data: URL', 'data:text/html,/oauth/authorize?'],
    ['a scheme after the slash', '/javascript:alert(1)'],
    ['a leading space', ' /oauth/authorize?x=1'],
    ['a tab inside', '/oauth/authorize?x=1\t'],
    ['a newline inside', '/oauth/authorize?x=1\nLocation: https://evil.example'],
    ['a NUL inside', '/calendar\u0000'],
    ['a C1 control inside', '/calendar?x=\u0085'],
    ['a non-breaking space inside', '/calendar?x=\u00a0'],
    ['a bidi override in the query', '/calendar?q=\u202eevil'],
    ['a raw non-ASCII letter', '/calendar?q=\u00e9'],
    ['a raw non-ASCII letter in the path', '/u/caf\u00e9'],
    ['dot segments', '/oauth/authorize/../../evil?x=1'],
    ['a dot segment that climbs to the API', '/calendar/../api/chat'],
    ['a single-dot segment', '/./calendar'],
    ['a trailing dot segment', '/calendar/..'],
    ['an encoded dot segment', '/calendar/%2e%2e/api/chat'],
    ['an encoded slash in the path', '/oauth%2Fauthorize?x=1'],
    ['an encoded letter in the path', '/%61pi/chat'],
    ['a path parameter', '/calendar;x=1'],
    ['an at sign in the path', '/u/@someone'],
    ['a trailing slash', '/calendar/'],
    ['a fragment', '/oauth/authorize?x=1#frag'],
    ['an API route', '/api/chat'],
    ['an API route with a query', '/api/calendar/events?x=1'],
    ['the sign-in’s own address', '/api/auth/callback/google'],
    ['the API root', '/api'],
    ['the login page', '/login'],
    ['an API route in another case', '/API/auth/signout'],
    ['the login page in another case', '/Login'],
    ['the login page with its own callback', '/login?callbackUrl=%2Fcalendar'],
    ['a path under the login page', '/login/again'],
  ])('refuses %s and falls back to the home page', (_name, raw) => {
    expect(loginCallbackTarget(raw)).toBe(DEFAULT_LOGIN_REDIRECT)
  })

  it('refuses an overlong URL', () => {
    expect(loginCallbackTarget(`/oauth/authorize?x=${'a'.repeat(8192)}`)).toBe('/')
  })

  it('falls back to the home page', () => {
    expect(DEFAULT_LOGIN_REDIRECT).toBe('/')
  })
})

describe('verifyPath', () => {
  it('carries the page to the second step as loginPath does', () => {
    expect(verifyPath(AUTHORIZE)).toMatch(/^\/login\/verify\?callbackUrl=/)
    expect(callbackOf(verifyPath(AUTHORIZE))).toBe(AUTHORIZE)
  })

  it('carries nothing the login page would refuse, itself included', () => {
    for (const target of ['/', '//evil.example', '/login/verify']) {
      expect(verifyPath(target)).toBe('/login/verify')
    }
  })
})

describe('confirmPath', () => {
  it.each([
    ['/settings', '/settings?confirmed=1'],
    ['/settings?tab=a', '/settings?tab=a&confirmed=1'],
    ['/settings?confirmed=1', '/settings?confirmed=1'],
    ['/', '/?confirmed=1'],
  ])('marks the way back to %s', (target, marked) => {
    expect(callbackOf(confirmPath(target))).toBe(marked)
    expect(loginCallbackTarget(marked)).toBe(marked)
  })
})

describe('withoutConfirmed', () => {
  it.each([
    ['/settings?confirmed=1', '/settings'],
    ['/settings?tab=a&confirmed=1', '/settings?tab=a'],
    ['/settings?tab=a%20b', '/settings?tab=a%20b'],
    ['/settings', '/settings'],
  ])('takes the mark off %s', (target, plain) => {
    expect(withoutConfirmed(target)).toBe(plain)
  })
})

describe('loginPath', () => {
  it.each([
    '/calendar',
    '/calendar?view=week&date=2026-12-10',
    `/goals/${GOAL_ID}/edit`,
    '/oauth/consent?client_id=dcr_abc&redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=a%20b',
    AUTHORIZE,
  ])('carries %s to /login as a callbackUrl the login page honours', (target) => {
    const path = loginPath(target)
    expect(path.startsWith(`${LOGIN_PATH}?callbackUrl=`)).toBe(true)
    expect(callbackOf(path)).toBe(target)
    expect(loginCallbackTarget(callbackOf(path) ?? undefined)).toBe(target)
  })

  it('percent-encodes the target, so it cannot add a parameter of its own', () => {
    expect(loginPath('/calendar?view=week&date=2026-12-10')).toBe(
      '/login?callbackUrl=%2Fcalendar%3Fview%3Dweek%26date%3D2026-12-10',
    )
  })

  it.each([
    ['the home page, which is where sign-in lands anyway', '/'],
    ['an absolute URL', 'https://evil.example/calendar'],
    ['a protocol-relative URL', '//evil.example/calendar'],
    ['a double slash in the query', '/calendar?next=https://evil.example'],
    ['an API route', '/api/chat'],
    ['the login page', '/login?callbackUrl=%2Fcalendar'],
    ['an empty target', ''],
  ])('sends %s to the bare login page', (_name, target) => {
    expect(loginPath(target)).toBe(LOGIN_PATH)
  })

  it('is the login page', () => {
    expect(LOGIN_PATH).toBe('/login')
  })
})

describe('redirectToLogin', () => {
  it('sends the browser to /login with the page it is on as the callback', () => {
    const assign = vi.fn<(url: string) => void>()
    redirectToLogin({ pathname: '/calendar', search: '?view=week&date=2026-12-10', assign })
    expect(assign).toHaveBeenCalledExactlyOnceWith(
      '/login?callbackUrl=%2Fcalendar%3Fview%3Dweek%26date%3D2026-12-10',
    )
  })

  it('drops a page address the login page would refuse', () => {
    const assign = vi.fn<(url: string) => void>()
    redirectToLogin({ pathname: '/calendar', search: '?next=//evil.example', assign })
    expect(assign).toHaveBeenCalledExactlyOnceWith('/login')
  })

  it("uses the window's own location by default", () => {
    const assign = vi.spyOn(window.location, 'assign').mockImplementation(() => {})
    redirectToLogin()
    expect(assign).toHaveBeenCalledOnce()
    expect(String(assign.mock.calls[0]?.[0]).startsWith('/login')).toBe(true)
    assign.mockRestore()
  })
})

describe('HTTP_UNAUTHORIZED', () => {
  it('is the status the proxy answers a signed-out API call with', () => {
    expect(HTTP_UNAUTHORIZED).toBe(401)
  })
})

// #485: Next's client throws the proxy's plain-text 401 to a server action as
// `new Error(<body>)`. An action whose own auth() finds no session throws the
// same word, though only a dev build passes it on. Either way, signed out.
describe('isSignedOutActionError', () => {
  it('knows the error a signed-out server action is thrown as', () => {
    expect(isSignedOutActionError(new Error(SIGNED_OUT_ACTION_MESSAGE))).toBe(true)
  })

  it.each([
    new Error('An unexpected response was received from the server.'),
    new Error('Unauthorized '),
    new Error('unauthorized'),
    new Error('Forbidden'),
    'Unauthorized',
    { message: 'Unauthorized' },
    null,
    undefined,
  ])('does not take %o for signed out', (error) => {
    expect(isSignedOutActionError(error)).toBe(false)
  })
})
