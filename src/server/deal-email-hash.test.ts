// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/env', () => ({ env: { AUTH_SECRET: 'unit-test-secret-at-least-32-characters' } }))

import { dealEmailHash } from '@/server/deal-email-hash'

describe('dealEmailHash', () => {
  // Computed outside this code (HKDF-SHA256, then HMAC-SHA256). A change here
  // means the rows already kept no longer match any sign-in email.
  it.each([
    [
      'ada.lovelace@example.com',
      'd5997a9517f083e0dc46004f71e43893d1c58c410f9ae5f020f0ee51b3954f91',
    ],
    ['adalovelace@gmail.com', 'e459a8b2d7cf913590b637b27374f1726e5550c5810aefbb96cb179b93cf2054'],
  ])('is fixed for %s', (email, hash) => {
    expect(dealEmailHash(email)).toBe(hash)
  })

  it.each([
    ['capitals', 'Ada.Lovelace@Example.COM', 'ada.lovelace@example.com'],
    ['spaces around it', ' ada@example.com ', 'ada@example.com'],
    ['dots at gmail.com', 'a.d.a@gmail.com', 'ada@gmail.com'],
    ['a plus part at gmail.com', 'ada+news+more@gmail.com', 'ada@gmail.com'],
    ['googlemail.com', 'A.da+news@GoogleMail.com', 'ada@gmail.com'],
  ])('reads two spellings of one mailbox as one: %s', (_, spelling, plain) => {
    expect(dealEmailHash(spelling)).toBe(dealEmailHash(plain))
  })

  it.each([
    ['dots elsewhere', 'a.da@example.com', 'ada@example.com'],
    ['a plus part elsewhere', 'ada+news@example.com', 'ada@example.com'],
    ['a domain that ends like gmail.com', 'a.da@notgmail.com', 'ada@notgmail.com'],
    ['the same name at two domains', 'ada@example.com', 'ada@gmail.com'],
  ])('tells two mailboxes apart: %s', (_, one, other) => {
    expect(dealEmailHash(one)).not.toBe(dealEmailHash(other))
  })

  it('takes text without a domain as it is', () => {
    expect(dealEmailHash('a.da+x')).toMatch(/^[0-9a-f]{64}$/)
    expect(dealEmailHash('a.da+x')).not.toBe(dealEmailHash('ada'))
  })
})
