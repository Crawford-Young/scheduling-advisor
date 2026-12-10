// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { GOOGLE_REVOKE_URL, googleApiRootOverride, googleRevokeUrl } from './google-api-root'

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
  })

  it('takes a loopback http root outside production', () => {
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('E2E_GOOGLE_API_ROOT', FAKE)
    expect(googleApiRootOverride()).toBe(FAKE)
    expect(googleRevokeUrl()).toBe(`${FAKE}revoke`)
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
