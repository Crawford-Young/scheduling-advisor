import { describe, it, expect } from 'vitest'
import {
  MAX_PUSH_AUTH_LENGTH,
  MAX_PUSH_ENDPOINT_LENGTH,
  MAX_PUSH_P256DH_LENGTH,
  pushSubscriptionSchema,
} from '@/lib/schemas/push-subscription'

// Shapes of real subscriptions: a P-256 public key is 65 bytes (87 base64url
// characters), the auth secret 16 bytes (22 characters).
const P256DH =
  'BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA_0QTpQtUbVlUls0VJXg7A8u-Ts1XbjhazAkj7I99e8QcYP7DkM'
const AUTH = 'tBHItJI5svbpez7KI4CCXg'
const valid = {
  endpoint: 'https://fcm.googleapis.com/fcm/send/abc:APA91bH',
  p256dh: P256DH,
  auth: AUTH,
}

function parses(input: object): boolean {
  return pushSubscriptionSchema.safeParse(input).success
}

describe('pushSubscriptionSchema endpoint', () => {
  it.each([
    'https://fcm.googleapis.com/fcm/send/dXzM0Z:APA91bGxT-3k_9q',
    'https://updates.push.services.mozilla.com/wpush/v2/gAAAAABl_x-Y',
    'https://web.push.apple.com/QGx8mJ2-Pzq_uUvK',
  ])('accepts the push service endpoint %s', (endpoint) => {
    expect(parses({ ...valid, endpoint })).toBe(true)
  })

  it.each([
    ['plain http', 'http://fcm.googleapis.com/fcm/send/abc'],
    ['an internal IP over http', 'http://10.0.0.1/push'],
    ['an internal IP over https', 'https://169.254.169.254/latest/meta-data'],
    ['localhost over https', 'https://localhost/push'],
    ['an IPv6 loopback over https', 'https://[::1]/push'],
    ['a javascript: URL', 'javascript:alert(1)'],
    ['a data: URL', 'data:text/plain,hi'],
    ['not a URL', 'not-a-url'],
  ])('rejects %s', (_name, endpoint) => {
    expect(parses({ ...valid, endpoint })).toBe(false)
  })

  // unsubscribeFromPush parses with this field, and must reach any stored row.
  it('leaves the choice of push service to the save', () => {
    expect(parses({ ...valid, endpoint: 'https://push.example.com/old' })).toBe(true)
  })

  it('caps the endpoint length', () => {
    const base = 'https://fcm.googleapis.com/fcm/send/'
    const atCap = base + 'a'.repeat(MAX_PUSH_ENDPOINT_LENGTH - base.length)

    expect(MAX_PUSH_ENDPOINT_LENGTH).toBe(2048)
    expect(parses({ ...valid, endpoint: atCap })).toBe(true)
    expect(parses({ ...valid, endpoint: `${atCap}a` })).toBe(false)
  })
})

describe('pushSubscriptionSchema keys', () => {
  it('accepts unpadded and padded base64url keys', () => {
    expect(parses(valid)).toBe(true)
    expect(parses({ ...valid, p256dh: `${P256DH}=`, auth: `${AUTH}==` })).toBe(true)
  })

  it.each([
    ['an empty p256dh', { p256dh: '' }],
    ['an empty auth', { auth: '' }],
    ['a standard-base64 p256dh', { p256dh: 'ab+c/d' }],
    ['markup in auth', { auth: '<script>' }],
    ['whitespace in p256dh', { p256dh: 'ab cd' }],
    ['a huge p256dh', { p256dh: 'a'.repeat(MAX_PUSH_P256DH_LENGTH + 1) }],
    ['a huge auth', { auth: 'a'.repeat(MAX_PUSH_AUTH_LENGTH + 1) }],
  ])('rejects %s', (_name, override) => {
    expect(parses({ ...valid, ...override })).toBe(false)
  })

  it('accepts keys at their caps', () => {
    expect(
      parses({
        ...valid,
        p256dh: 'a'.repeat(MAX_PUSH_P256DH_LENGTH),
        auth: 'a'.repeat(MAX_PUSH_AUTH_LENGTH),
      }),
    ).toBe(true)
  })
})
