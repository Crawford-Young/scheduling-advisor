// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'

const env = vi.hoisted(() => ({
  NEXT_PUBLIC_APP_URL: 'https://app.example.test',
  OUTLOOK_CLIENT_ID: 'client' as string | undefined,
  OUTLOOK_CLIENT_SECRET: 'secret' as string | undefined,
}))
vi.mock('@/env', () => ({ env }))

import {
  OUTLOOK_CONNECT,
  graphRoot,
  outlookAuthorizeUrl,
  outlookCredentials,
  outlookRedirectUri,
  outlookTokenUrl,
} from './config'

const FAKE = 'http://127.0.0.1:4603/'

afterEach(() => {
  vi.unstubAllEnvs()
  env.OUTLOOK_CLIENT_ID = 'client'
  env.OUTLOOK_CLIENT_SECRET = 'secret'
})

describe('outlook config', () => {
  it('is off: a registration alone does not turn it on', () => {
    vi.stubEnv('E2E_MICROSOFT_API_ROOT', '')
    expect(OUTLOOK_CONNECT).toBe(false)
    expect(outlookCredentials()).toBeNull()
    vi.stubEnv('E2E_MICROSOFT_API_ROOT', FAKE)
    vi.stubEnv('NODE_ENV', 'production')
    expect(outlookCredentials()).toBeNull()
  })

  it('is on against a fake Microsoft, with both halves of the registration', () => {
    vi.stubEnv('E2E_MICROSOFT_API_ROOT', FAKE)
    expect(outlookCredentials()).toEqual({ clientId: 'client', clientSecret: 'secret' })
    env.OUTLOOK_CLIENT_SECRET = undefined
    expect(outlookCredentials()).toBeNull()
    env.OUTLOOK_CLIENT_SECRET = 'secret'
    env.OUTLOOK_CLIENT_ID = ''
    expect(outlookCredentials()).toBeNull()
  })

  it("uses Microsoft's own hosts by default", () => {
    vi.stubEnv('E2E_MICROSOFT_API_ROOT', '')
    expect(outlookAuthorizeUrl()).toBe(
      'https://login.microsoftonline.com/common/oauth2/v2.0/authorize',
    )
    expect(outlookTokenUrl()).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/token')
    expect(graphRoot()).toBe('https://graph.microsoft.com/v1.0/')
  })

  it('takes a loopback root outside production', () => {
    vi.stubEnv('E2E_MICROSOFT_API_ROOT', FAKE)
    expect(outlookAuthorizeUrl()).toBe(`${FAKE}common/oauth2/v2.0/authorize`)
    expect(outlookTokenUrl()).toBe(`${FAKE}common/oauth2/v2.0/token`)
    expect(graphRoot()).toBe(`${FAKE}v1.0/`)
  })

  it('ignores the override in production, and any root that is not loopback', () => {
    vi.stubEnv('E2E_MICROSOFT_API_ROOT', 'https://evil.example.test/')
    expect(graphRoot()).toBe('https://graph.microsoft.com/v1.0/')
    vi.stubEnv('E2E_MICROSOFT_API_ROOT', FAKE)
    vi.stubEnv('NODE_ENV', 'production')
    expect(graphRoot()).toBe('https://graph.microsoft.com/v1.0/')
  })

  it('returns to the app on one fixed path', () => {
    expect(outlookRedirectUri()).toBe('https://app.example.test/api/connect/outlook/callback')
  })
})
