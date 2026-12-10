import { describe, expect, it } from 'vitest'

import { DEFAULT_LOGIN_REDIRECT, loginCallbackTarget } from './login-callback'

// Open-redirect defence (cybond-specs#37, design note §10, §11 "Open
// redirect"): `/login?callbackUrl=` is honoured ONLY for a same-origin
// relative path to the OAuth authorize endpoint. Everything else signs in to
// the home page, as before.

const AUTHORIZE = '/oauth/authorize?response_type=code&client_id=dcr_abc&state=xyz'

describe('loginCallbackTarget', () => {
  it('honours a relative /oauth/authorize URL with a query', () => {
    expect(loginCallbackTarget(AUTHORIZE)).toBe(AUTHORIZE)
  })

  it('honours percent-encoded redirect URIs inside the query', () => {
    const url = '/oauth/authorize?redirect_uri=https%3A%2F%2Fclaude.ai%2Fcb&state=s'
    expect(loginCallbackTarget(url)).toBe(url)
  })

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['the home page', '/'],
    ['another app page', '/calendar'],
    ['the authorize path with no query', '/oauth/authorize'],
    ['a lookalike path', '/oauth/authorize-evil?x=1'],
    ['a deeper path', '/oauth/authorize/x?x=1'],
    ['the consent page', '/oauth/consent'],
    ['an absolute https URL', 'https://evil.example/oauth/authorize?x=1'],
    ['an absolute URL to this site', 'https://cybond.crawfordyoung.dev/oauth/authorize?x=1'],
    ['a protocol-relative URL', '//evil.example/oauth/authorize?x=1'],
    ['a backslash host', '/\\evil.example/oauth/authorize?x=1'],
    ['a backslash in the query', '/oauth/authorize?x=\\\\evil.example'],
    ['a double slash in the query', '/oauth/authorize?redirect_uri=https://evil.example'],
    ['a javascript: URL', 'javascript:alert(1)//oauth/authorize?'],
    ['a data: URL', 'data:text/html,/oauth/authorize?'],
    ['a leading space', ' /oauth/authorize?x=1'],
    ['a tab inside', '/oauth/authorize?x=1\t'],
    ['a newline inside', '/oauth/authorize?x=1\nLocation: https://evil.example'],
    ['dot segments', '/oauth/authorize/../../evil?x=1'],
    ['an encoded slash in the path', '/oauth%2Fauthorize?x=1'],
    ['a fragment', '/oauth/authorize?x=1#frag'],
    ['an array of values', [AUTHORIZE, AUTHORIZE]],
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
