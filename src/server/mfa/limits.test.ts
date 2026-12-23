// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import {
  emailAccountRatelimit,
  emailCodeRatelimit,
  emailIpRatelimit,
  mfaAccountRatelimit,
  mfaIpRatelimit,
  mfaRecoveryRatelimit,
  passkeyRatelimit,
} from '@/lib/redis'
import { cancelLinkLimit, codeLimit, emailLimit, passkeyLimit } from './limits'

vi.mock('next/headers', () => ({
  headers: vi.fn(async () => new Headers({ 'x-forwarded-for': '203.0.113.7' })),
}))
vi.mock('@/lib/client-ip', () => ({
  clientIp: ({ headers }: { headers: Headers }) => headers.get('x-forwarded-for'),
}))
vi.mock('@/lib/redis', () => ({
  emailAccountRatelimit: { name: 'email account' },
  emailCodeRatelimit: { name: 'email code' },
  emailIpRatelimit: { name: 'email ip' },
  mfaAccountRatelimit: { name: 'account' },
  mfaIpRatelimit: { name: 'ip' },
  mfaRecoveryRatelimit: { name: 'recovery' },
  passkeyRatelimit: { name: 'passkey' },
}))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))

const limited = vi.mocked(checkRateLimit)

beforeEach(() => {
  limited.mockReset().mockResolvedValue('ok')
})

describe('codeLimit', () => {
  it('counts a try for the IP and for the account, refusing both when the limiter is down', async () => {
    await expect(codeLimit('authenticator', 'u1')).resolves.toBe('ok')
    expect(limited.mock.calls).toEqual([
      ['mfa:ip:203.0.113.7', { failClosed: true, limiter: mfaIpRatelimit }],
      ['mfa:authenticator:u:u1', { failClosed: true, limiter: mfaAccountRatelimit }],
    ])
  })

  it('counts recovery codes apart, in a limiter of their own', async () => {
    await codeLimit('recovery', 'u1')
    expect(limited.mock.lastCall).toEqual([
      'mfa:recovery:u:u1',
      { failClosed: true, limiter: mfaRecoveryRatelimit },
    ])
  })

  it('counts tries at an emailed code apart too, for the session that asked for it', async () => {
    await codeLimit('email', 's1')
    expect(limited.mock.lastCall).toEqual([
      'mfa:email:s:s1',
      { failClosed: true, limiter: emailCodeRatelimit },
    ])
  })

  it.each(['limited', 'unavailable'] as const)(
    'takes nothing from the account when the IP is %s',
    async (outcome) => {
      limited.mockResolvedValueOnce(outcome)
      await expect(codeLimit('authenticator', 'u1')).resolves.toBe(outcome)
      expect(limited).toHaveBeenCalledTimes(1)
    },
  )

  it('answers with the account limit when the IP is fine', async () => {
    limited.mockResolvedValueOnce('ok').mockResolvedValueOnce('limited')
    await expect(codeLimit('authenticator', 'u1')).resolves.toBe('limited')
  })
})

describe('passkeyLimit', () => {
  it('counts per IP and stays open when the limiter is down', async () => {
    await expect(passkeyLimit()).resolves.toBe('ok')
    expect(limited.mock.calls).toEqual([['passkey:ip:203.0.113.7', { limiter: passkeyRatelimit }]])
  })
})

describe('emailLimit', () => {
  it('counts per IP and per account, sending nothing when the limiter is down', async () => {
    await expect(emailLimit('u1')).resolves.toBe('ok')
    expect(limited.mock.calls).toEqual([
      ['email:ip:203.0.113.7', { failClosed: true, limiter: emailIpRatelimit }],
      ['email:u:u1', { failClosed: true, limiter: emailAccountRatelimit }],
    ])
  })

  it.each(['limited', 'unavailable'] as const)('stops at the IP when it is %s', async (outcome) => {
    limited.mockResolvedValueOnce(outcome)
    await expect(emailLimit('u1')).resolves.toBe(outcome)
    expect(limited).toHaveBeenCalledTimes(1)
  })
})

describe('cancelLinkLimit', () => {
  it('counts per IP and stays open when the limiter is down', async () => {
    await expect(cancelLinkLimit()).resolves.toBe('ok')
    expect(limited.mock.calls).toEqual([
      ['cancel-link:ip:203.0.113.7', { limiter: passkeyRatelimit }],
    ])
  })
})
