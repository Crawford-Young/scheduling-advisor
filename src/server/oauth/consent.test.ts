import { beforeEach, describe, expect, it, vi } from 'vitest'

// The check the consent page and the decide action share (cybond-specs#37,
// §2.3, §11 "Consent CSRF"): the cookie must be ours, unexpired and bound to
// the signed-in user, and its client and redirect URI must still hold in the
// database. Any failure is one answer, so nothing says which check failed.

const { mockFindClient } = vi.hoisted(() => ({ mockFindClient: vi.fn() }))
vi.mock('./store', () => ({ findClient: mockFindClient }))

import { checkConsent, consentView } from './consent'
import { consentKey, newConsentTicket, sealConsent, type ConsentTicket } from './consent-cookie'
import { BLOCKER_RESOURCE } from './config'
import { EXTENSION_CLIENT, EXTENSION_CLIENT_ID, EXTENSION_REDIRECT_URI } from './extension-client'
import type { OAuthClient } from './store'

const KEY = consentKey('a-test-secret-that-is-at-least-32-characters')
const NOW = 1_800_000_000
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback'

const CLIENT: OAuthClient = {
  id: 'dcr_abc',
  kind: 'dcr',
  clientName: 'Claude',
  redirectUris: [REDIRECT],
  clientUri: null,
  metadataExpiresAt: null,
}

const TICKET: ConsentTicket = newConsentTicket(
  {
    clientId: 'dcr_abc',
    redirectUri: REDIRECT,
    codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    scopes: ['cybond.read', 'cybond.checkins'],
    resource: 'https://cybond.crawfordyoung.dev/api/mcp',
    state: 'st',
  },
  'user-1',
  NOW,
)

function check(cookieValue: string | undefined, userId = 'user-1') {
  return checkConsent({ cookieValue, userId, key: KEY, nowSeconds: NOW })
}

beforeEach(() => {
  vi.clearAllMocks()
  mockFindClient.mockResolvedValue(CLIENT)
})

describe('checkConsent', () => {
  it('answers the ticket and the stored client for the user it was issued to', async () => {
    expect(await check(sealConsent(TICKET, KEY))).toEqual({
      ok: true,
      ticket: TICKET,
      client: CLIENT,
    })
    expect(mockFindClient).toHaveBeenCalledWith('dcr_abc')
  })

  it('refuses another user’s cookie (other-user cookie)', async () => {
    expect(await check(sealConsent(TICKET, KEY), 'user-2')).toEqual({ ok: false })
    expect(mockFindClient).not.toHaveBeenCalled()
  })

  it('refuses a tampered cookie (cookie tamper)', async () => {
    const [body, mac] = sealConsent(TICKET, KEY).split('.')
    const forged = Buffer.from(
      Buffer.from(body!, 'base64url').toString().replace('user-1', 'user-2'),
    ).toString('base64url')
    expect(await check(`${forged}.${mac}`, 'user-2')).toEqual({ ok: false })
  })

  it('refuses no cookie and an expired one', async () => {
    expect(await check(undefined)).toEqual({ ok: false })
    expect(
      await checkConsent({
        cookieValue: sealConsent(TICKET, KEY),
        userId: 'user-1',
        key: KEY,
        nowSeconds: TICKET.expiresAt,
      }),
    ).toEqual({ ok: false })
  })

  it('refuses a client that is gone', async () => {
    mockFindClient.mockResolvedValue(null)
    expect(await check(sealConsent(TICKET, KEY))).toEqual({ ok: false })
  })

  it('refuses a redirect URI the client no longer registers', async () => {
    mockFindClient.mockResolvedValue({ ...CLIENT, redirectUris: ['https://claude.ai/other'] })
    expect(await check(sealConsent(TICKET, KEY))).toEqual({ ok: false })
  })
})

describe('consentView (phishing names)', () => {
  it('shows the cleaned name, the redirect host, the asked scopes, the plan and the nonce', () => {
    const view = consentView(TICKET, { ...CLIENT, clientName: 'Cla‮ude\n' }, true)
    expect(view).toEqual({
      clientName: 'Claude',
      firstParty: false,
      redirectHost: 'claude.ai',
      runsLocally: false,
      scopes: ['cybond.read', 'cybond.checkins'],
      planActive: true,
      nonce: TICKET.nonce,
    })
  })

  it('says the app runs locally when every registered URI is loopback, and shows the port', () => {
    const local = 'http://127.0.0.1:33418/callback'
    const view = consentView(
      { ...TICKET, redirectUri: local },
      { ...CLIENT, redirectUris: [local, 'http://localhost/cb'] },
      false,
    )
    expect(view).toMatchObject({
      redirectHost: '127.0.0.1:33418',
      runsLocally: true,
      planActive: false,
    })
  })

  it('does not say local when any registered URI is remote', () => {
    const local = 'http://127.0.0.1:33418/callback'
    const view = consentView(
      { ...TICKET, redirectUri: local },
      { ...CLIENT, redirectUris: [local, REDIRECT] },
      true,
    )
    expect(view.runsLocally).toBe(false)
  })
})

describe('checkConsent: the browser extension (#841)', () => {
  const blockerTicket: ConsentTicket = {
    ...TICKET,
    clientId: EXTENSION_CLIENT_ID,
    redirectUri: EXTENSION_REDIRECT_URI,
    scopes: ['blocker:read'],
    resource: BLOCKER_RESOURCE,
  }

  it('answers the built-in client, never a stored row', async () => {
    expect(await check(sealConsent(blockerTicket, KEY))).toEqual({
      ok: true,
      ticket: blockerTicket,
      client: EXTENSION_CLIENT,
    })
    expect(mockFindClient).not.toHaveBeenCalled()
  })

  it('refuses another client a redirect to the extension', async () => {
    mockFindClient.mockResolvedValue({ ...CLIENT, redirectUris: [EXTENSION_REDIRECT_URI] })
    const ticket = { ...TICKET, redirectUri: EXTENSION_REDIRECT_URI }
    expect(await check(sealConsent(ticket, KEY))).toEqual({ ok: false })
  })

  it('tells the screen it is Cybond’s own, by its id and not its name', () => {
    expect(consentView(blockerTicket, EXTENSION_CLIENT, true).firstParty).toBe(true)
    const namesake = { ...CLIENT, clientName: EXTENSION_CLIENT.clientName }
    expect(consentView(TICKET, namesake, true).firstParty).toBe(false)
  })
})
