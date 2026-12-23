import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  CONSENT_COOKIE,
  CONSENT_COOKIE_OPTIONS,
  CONSENT_TTL_SECONDS,
  consentCookieHeader,
  consentKey,
  newConsentTicket,
  nonceMatches,
  openConsent,
  sealConsent,
  type AuthorizationRequest,
  type ConsentTicket,
} from './consent-cookie'

// §2.3 and §11 "Consent CSRF": the validated authorize request travels to the
// consent page and the decide action in a `__Host-` cookie, HMAC-signed with a
// key derived (HKDF) from AUTH_SECRET under a fixed label, bound to the user
// it was issued to, with a nonce the consent form must echo.

const SECRET = 'a-test-secret-that-is-at-least-32-characters'
const KEY = consentKey(SECRET)
const NOW = 1_800_000_000

const REQUEST: AuthorizationRequest = {
  clientId: 'dcr_abc',
  redirectUri: 'https://claude.ai/api/mcp/auth_callback',
  codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
  scopes: ['cybond.read', 'cybond.write'],
  resource: 'https://cybond.crawfordyoung.dev/api/mcp',
  state: 'st-123',
}

function ticket(overrides: Partial<ConsentTicket> = {}): ConsentTicket {
  return { ...newConsentTicket(REQUEST, 'user-1', NOW), ...overrides }
}

function b64(value: string): string {
  return Buffer.from(value).toString('base64url')
}

/** A cookie signed with the real key over any payload: proves shape checks, not the MAC. */
function signedOver(payload: string): string {
  const body = b64(payload)
  const mac = createHmac('sha256', KEY).update(`cy_authz.v1.${body}`).digest('base64url')
  return `${body}.${mac}`
}

describe('the seal', () => {
  it('has not changed since the first cookie was issued: same key, same MAC', () => {
    const fixed = { userId: 'user-1', nonce: 'n-1', expiresAt: 1_800_000_600 } as ConsentTicket
    expect(sealConsent(fixed, KEY).split('.')[1]).toBe(
      's9567essvsX4UcRH0dBtuytJ2bmXtBNw9CAvuk01UYI',
    )
  })
})

describe('consentKey', () => {
  it('derives 32 bytes, stable for one secret', () => {
    expect(consentKey(SECRET)).toHaveLength(32)
    expect(consentKey(SECRET).equals(KEY)).toBe(true)
  })

  it('is not the secret itself and differs per secret', () => {
    expect(KEY.equals(Buffer.from(SECRET).subarray(0, 32))).toBe(false)
    expect(consentKey(`${SECRET}-other`).equals(KEY)).toBe(false)
  })
})

describe('newConsentTicket', () => {
  it('binds the request to the user, expires in ten minutes, and carries a fresh nonce', () => {
    const t = newConsentTicket(REQUEST, 'user-1', NOW)
    expect(t).toMatchObject({ ...REQUEST, userId: 'user-1', expiresAt: NOW + 600 })
    expect(t.nonce).toMatch(/^[A-Za-z0-9_-]{22,}$/)
    expect(newConsentTicket(REQUEST, 'user-1', NOW).nonce).not.toBe(t.nonce)
    expect(CONSENT_TTL_SECONDS).toBe(600)
  })
})

describe('sealConsent / openConsent', () => {
  it('round-trips a ticket', () => {
    const t = ticket()
    expect(openConsent(sealConsent(t, KEY), KEY, NOW)).toEqual(t)
  })

  it('round-trips a request without state', () => {
    const t = ticket({ state: null })
    expect(openConsent(sealConsent(t, KEY), KEY, NOW)).toEqual(t)
  })

  it('refuses a tampered payload (cookie tamper)', () => {
    const [, mac] = sealConsent(ticket(), KEY).split('.')
    const forged = b64(JSON.stringify({ ...ticket(), userId: 'attacker' }))
    expect(openConsent(`${forged}.${mac}`, KEY, NOW)).toBeNull()
  })

  it('refuses a tampered signature', () => {
    const [body] = sealConsent(ticket(), KEY).split('.')
    expect(openConsent(`${body}.${b64('x'.repeat(32))}`, KEY, NOW)).toBeNull()
    expect(openConsent(`${body}.short`, KEY, NOW)).toBeNull()
  })

  it('refuses a cookie signed under another secret', () => {
    expect(openConsent(sealConsent(ticket(), consentKey(`${SECRET}-x`)), KEY, NOW)).toBeNull()
  })

  it('refuses an expired ticket, and accepts it up to its last second', () => {
    const sealed = sealConsent(ticket(), KEY)
    expect(openConsent(sealed, KEY, NOW + 599)).not.toBeNull()
    expect(openConsent(sealed, KEY, NOW + 600)).toBeNull()
  })

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['no signature', 'abc'],
    ['three parts', 'a.b.c'],
  ])('refuses a malformed cookie: %s', (_name, value) => {
    expect(openConsent(value, KEY, NOW)).toBeNull()
  })

  it.each([
    ['not JSON', 'not json'],
    ['JSON of the wrong shape', JSON.stringify({ userId: 'u' })],
    ['an unknown scope', JSON.stringify({ ...ticket(), scopes: ['cybond.admin'] })],
    ['an extra field', JSON.stringify({ ...ticket(), admin: true })],
  ])('refuses a correctly signed payload that is %s', (_name, payload) => {
    expect(openConsent(signedOver(payload), KEY, NOW)).toBeNull()
  })
})

describe('nonceMatches', () => {
  it('accepts the ticket nonce and nothing else', () => {
    const t = ticket()
    expect(nonceMatches(t, t.nonce)).toBe(true)
    expect(nonceMatches(t, `${t.nonce}x`)).toBe(false)
    expect(nonceMatches(t, '')).toBe(false)
    expect(
      nonceMatches(
        t,
        t.nonce.replace(/^./, (c) => (c === 'A' ? 'B' : 'A')),
      ),
    ).toBe(false)
  })
})

describe('the cookie', () => {
  it('is a __Host- cookie: HttpOnly, Secure, SameSite=Lax, Path=/, ten minutes', () => {
    expect(CONSENT_COOKIE).toBe('__Host-cy_authz')
    expect(consentCookieHeader('v.m')).toBe(
      '__Host-cy_authz=v.m; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax',
    )
    expect(CONSENT_COOKIE_OPTIONS).toEqual({
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
    })
  })
})
