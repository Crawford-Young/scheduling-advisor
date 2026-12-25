// @vitest-environment node
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { consentKey } from '@/server/oauth/consent-cookie'
import { pkceChallengeOf } from '@/server/oauth/crypto'
import {
  CONNECT_COOKIE_OPTIONS,
  CONNECT_TTL_SECONDS,
  challengeOf,
  connectCookieName,
  connectKey,
  newConnectTicket,
  openConnect,
  sealConnect,
} from './connect-cookie'

const SECRET = 's'.repeat(32)
const KEY = connectKey(SECRET, 'google')
const NOW = 1_000
const issue = () => newConnectTicket({ userId: 'user-1', returnTo: '/settings', nowSeconds: NOW })
const ticket = issue()
const sealed = sealConnect(ticket, 'google', KEY)
const args = {
  provider: 'google' as const,
  key: KEY,
  nowSeconds: NOW,
  userId: 'user-1',
  state: ticket.state,
}

describe('the connect cookie', () => {
  it('is host-only, script-blind and short-lived', () => {
    expect(connectCookieName('google')).toBe('__Host-cy_google')
    expect(connectCookieName('outlook')).toBe('__Host-cy_outlook')
    expect(CONNECT_COOKIE_OPTIONS).toEqual({
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: CONNECT_TTL_SECONDS,
    })
  })

  it('draws a fresh state, nonce and verifier each time', () => {
    const other = issue()
    const drawn = [ticket, other].flatMap(({ state, nonce, verifier }) => [state, nonce, verifier])
    expect(new Set(drawn).size).toBe(6)
    expect(challengeOf(ticket)).toBe(pkceChallengeOf(ticket.verifier))
  })

  it('opens for the same person and the same state', () => {
    expect(openConnect(sealed, args)).toEqual(ticket)
  })

  it.each([
    ['another user', { userId: 'user-2' }],
    ['another state', { state: issue().state }],
    ['a state of another length', { state: 'x' }],
    ['no state', { state: null }],
    ['an expired ticket', { nowSeconds: NOW + CONNECT_TTL_SECONDS }],
    ['a ticket opened as another provider', { provider: 'outlook' as const }],
    ["another provider's key", { key: connectKey(SECRET, 'outlook') }],
    ["the consent cookie's key", { key: consentKey(SECRET) }],
  ])('refuses %s', (_, change) => {
    expect(openConnect(sealed, { ...args, ...change })).toBeNull()
  })

  it('signs under its own context, so no other ticket passes for it', () => {
    const [body, mac] = sealed.split('.')
    const macUnder = (context: string) =>
      createHmac('sha256', KEY).update(`${context}${body}`).digest('base64url')
    expect(mac).toBe(macUnder('cy_google.v1.'))
    expect(openConnect(`${body}.${macUnder('cy_authz.v1.')}`, args)).toBeNull()
  })

  it('refuses a missing cookie', () => {
    expect(openConnect(undefined, args)).toBeNull()
  })
})
