import { describe, expect, it } from 'vitest'
import {
  MAX_REDIRECT_URI_LENGTH,
  isAllowedRedirectUri,
  isLoopbackRedirect,
  isRegisteredRedirect,
  redirectHostOf,
} from './redirect-uri'

// §10 of the design note: registered list only, exact string match, https
// except loopback http (RFC 8252), no fragment, no userinfo, ≤ 2048 chars, no
// javascript:/data:/custom schemes in v1. The open-redirect threat's table test.
const ACCEPTED = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://client.example.test/cb?x=1',
  'https://client.example.test:8443/cb',
  'http://127.0.0.1/callback',
  'http://127.0.0.1:33418/callback',
  'http://localhost:6274/oauth/callback',
  'http://[::1]:8080/cb',
]

const REFUSED: ReadonlyArray<readonly [string, string]> = [
  ['plain http to a real host', 'http://client.example.test/cb'],
  ['http to a host that only starts like loopback', 'http://127.0.0.1.evil.test/cb'],
  ['http to localhost as a subdomain', 'http://localhost.evil.test/cb'],
  ['a fragment', 'https://client.example.test/cb#frag'],
  ['an empty fragment', 'https://client.example.test/cb#'],
  ['userinfo', 'https://user:pass@client.example.test/cb'],
  ['an empty userinfo', 'https://@client.example.test/cb'],
  ['userinfo that hides the real host', 'https://client.example.test@evil.test/cb'],
  ['javascript:', 'javascript:alert(1)'],
  ['data:', 'data:text/html,hi'],
  ['a custom scheme', 'cursor://anysphere.cursor-mcp/oauth/callback'],
  ['a relative path', '/cb'],
  ['a protocol-relative URL', '//client.example.test/cb'],
  ['not a URL', 'not a url'],
  ['a malformed host', 'https://[bad/cb'],
  ['an empty authority', 'https:///cb'],
  ['whitespace', 'https://client.example.test/c b'],
  ['a leading space', ' https://client.example.test/cb'],
  ['a control character', 'https://client.example.test/cb\n'],
  ['too long', `https://client.example.test/${'a'.repeat(MAX_REDIRECT_URI_LENGTH)}`],
  ['an empty string', ''],
]

describe('isAllowedRedirectUri', () => {
  it.each(ACCEPTED)('accepts %s', (uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(true)
  })

  it.each(REFUSED)('refuses %s', (_why, uri) => {
    expect(isAllowedRedirectUri(uri)).toBe(false)
  })

  it('caps the length at 2048', () => {
    const base = 'https://client.example.test/'
    expect(MAX_REDIRECT_URI_LENGTH).toBe(2048)
    expect(isAllowedRedirectUri(base + 'a'.repeat(2048 - base.length))).toBe(true)
    expect(isAllowedRedirectUri(base + 'a'.repeat(2049 - base.length))).toBe(false)
  })
})

describe('isRegisteredRedirect', () => {
  const registered = ['https://client.example.test/cb', 'http://127.0.0.1:4000/cb']

  it('matches only an exact string: no prefix, no normalisation', () => {
    expect(isRegisteredRedirect(registered, 'https://client.example.test/cb')).toBe(true)
    expect(isRegisteredRedirect(registered, 'http://127.0.0.1:4000/cb')).toBe(true)
    expect(isRegisteredRedirect(registered, 'https://client.example.test/cb/')).toBe(false)
    expect(isRegisteredRedirect(registered, 'https://client.example.test/cb?x=1')).toBe(false)
    expect(isRegisteredRedirect(registered, 'https://CLIENT.example.test/cb')).toBe(false)
    expect(isRegisteredRedirect(registered, 'https://client.example.test:443/cb')).toBe(false)
    expect(isRegisteredRedirect(registered, 'http://127.0.0.1:4001/cb')).toBe(false)
    expect(isRegisteredRedirect(registered, 'https://client.example.test/c')).toBe(false)
  })

  it('refuses a registered string the rules no longer allow', () => {
    expect(isRegisteredRedirect(['javascript:alert(1)'], 'javascript:alert(1)')).toBe(false)
  })
})

describe('redirect hosts', () => {
  it('names the host the user is sent back to', () => {
    expect(redirectHostOf('https://claude.ai/api/mcp/auth_callback')).toBe('claude.ai')
    expect(redirectHostOf('http://127.0.0.1:33418/callback')).toBe('127.0.0.1:33418')
  })

  it('names the scheme of the phone app’s redirect, which has no host', () => {
    expect(redirectHostOf('dev.crawfordyoung.cybond:/oauth/callback')).toBe(
      'dev.crawfordyoung.cybond',
    )
  })

  it('tells loopback redirects apart', () => {
    expect(isLoopbackRedirect('http://localhost:6274/cb')).toBe(true)
    expect(isLoopbackRedirect('http://[::1]:8080/cb')).toBe(true)
    expect(isLoopbackRedirect('http://127.0.0.1/cb')).toBe(true)
    expect(isLoopbackRedirect('https://localhost/cb')).toBe(false)
    expect(isLoopbackRedirect('https://claude.ai/cb')).toBe(false)
  })
})
