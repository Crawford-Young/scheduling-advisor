// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  GOOGLE_AUTHORIZE_URL,
  GOOGLE_REVOKE_URL,
  OAUTH_TOKEN_URL,
  googleApiRootOverride,
  googleAuthorizeUrl,
  googleRevokeUrl,
  googleTokenUrl,
  isTokenRefreshError,
} from './google-api-root'

// The test-only Google host override (cybond-specs#44 slice 3b): the e2e dev
// server points the Google client at a fake on loopback. Env only (no request
// can set it), ignored in production, and only a loopback http URL is taken.

const FAKE = 'http://127.0.0.1:4794/'

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('googleApiRootOverride', () => {
  it('is null by default: the client keeps the real Google host', () => {
    vi.stubEnv('E2E_GOOGLE_API_ROOT', '')
    expect(googleApiRootOverride()).toBeNull()
    expect(googleRevokeUrl()).toBe(GOOGLE_REVOKE_URL)
    expect(GOOGLE_REVOKE_URL).toBe('https://oauth2.googleapis.com/revoke')
    expect(googleAuthorizeUrl()).toBe(GOOGLE_AUTHORIZE_URL)
    expect(GOOGLE_AUTHORIZE_URL).toBe('https://accounts.google.com/o/oauth2/v2/auth')
    expect(googleTokenUrl()).toBe(OAUTH_TOKEN_URL)
    expect(OAUTH_TOKEN_URL).toBe('https://oauth2.googleapis.com/token')
  })

  it('takes a loopback http root outside production', () => {
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('E2E_GOOGLE_API_ROOT', FAKE)
    expect(googleApiRootOverride()).toBe(FAKE)
    expect(googleRevokeUrl()).toBe(`${FAKE}revoke`)
    expect(googleAuthorizeUrl()).toBe(`${FAKE}authorize`)
    expect(googleTokenUrl()).toBe(`${FAKE}token`)
    expect(isTokenRefreshError({ config: { url: `${FAKE}token` } })).toBe(true)
    expect(isTokenRefreshError({ config: { url: OAUTH_TOKEN_URL } })).toBe(false)
  })

  it('is ignored in production', () => {
    vi.stubEnv('NODE_ENV', 'production')
    vi.stubEnv('E2E_GOOGLE_API_ROOT', FAKE)
    expect(googleApiRootOverride()).toBeNull()
    expect(googleRevokeUrl()).toBe(GOOGLE_REVOKE_URL)
  })

  it('refuses anything but a loopback http root', () => {
    vi.stubEnv('NODE_ENV', 'development')
    for (const value of [
      'https://evil.example/',
      'http://127.0.0.1.evil.example/',
      'http://127.0.0.1:4794',
      'http://localhost:4794/',
      'http://127.0.0.1:4794/x/',
    ]) {
      vi.stubEnv('E2E_GOOGLE_API_ROOT', value)
      expect(googleApiRootOverride()).toBeNull()
    }
  })
})
