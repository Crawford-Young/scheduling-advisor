// @vitest-environment node
import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { consentKey } from '@/server/oauth/consent-cookie'
import { pkceChallengeOf } from '@/server/oauth/crypto'
import {
  CONNECT_COOKIE,
  CONNECT_COOKIE_OPTIONS,
  CONNECT_TTL_SECONDS,
  challengeOf,
  connectKey,
  newConnectTicket,
  openConnect,
  sealConnect,
} from './connect-cookie'

const SECRET = 's'.repeat(32)
const KEY = connectKey(SECRET)
const NOW = 1_000
const ticket = newConnectTicket('user-1', NOW)
const sealed = sealConnect(ticket, KEY)
const args = { key: KEY, nowSeconds: NOW, userId: 'user-1', state: ticket.state }

describe('the connect cookie', () => {
  it('is host-only, script-blind and short-lived', () => {
    expect(CONNECT_COOKIE.startsWith('__Host-')).toBe(true)
    expect(CONNECT_COOKIE_OPTIONS).toEqual({
      path: '/',
      httpOnly: true,
      secure: true,
      sameSite: 'lax',
      maxAge: CONNECT_TTL_SECONDS,
    })
  })

  it('draws a fresh state, nonce and verifier each time', () => {
    const other = newConnectTicket('user-1', NOW)
    const drawn = [ticket, other].flatMap(({ state, nonce, verifier }) => [state, nonce, verifier])
    expect(new Set(drawn).size).toBe(6)
    expect(challengeOf(ticket)).toBe(pkceChallengeOf(ticket.verifier))
  })

  it('opens for the same person and the same state', () => {
    expect(openConnect(sealed, args)).toEqual(ticket)
  })

  it.each([
    ['another user', { userId: 'user-2' }],
    ['another state', { state: newConnectTicket('user-1', NOW).state }],
    ['a state of another length', { state: 'x' }],
    ['no state', { state: null }],
    ['an expired ticket', { nowSeconds: NOW + CONNECT_TTL_SECONDS }],
    ["the consent cookie's key", { key: consentKey(SECRET) }],
  ])('refuses %s', (_, change) => {
    expect(openConnect(sealed, { ...args, ...change })).toBeNull()
  })

  it('signs under its own context, so no other ticket passes for it', () => {
    const [body, mac] = sealed.split('.')
    const macUnder = (context: string) =>
      createHmac('sha256', KEY).update(`${context}${body}`).digest('base64url')
    expect(mac).toBe(macUnder('cy_outlook.v1.'))
    expect(openConnect(`${body}.${macUnder('cy_authz.v1.')}`, args)).toBeNull()
  })

  it('refuses a missing cookie', () => {
    expect(openConnect(undefined, args)).toBeNull()
  })
})
