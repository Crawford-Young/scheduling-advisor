import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clientIp,
  DEFAULT_TRUSTED_PROXY_HOPS,
  MAX_TRUSTED_PROXY_HOPS,
  trustedProxyHopsSchema,
} from '@/lib/client-ip'

// 35.191.0.0/16 is a Google front-end range: the hop Google appends last.
const GOOGLE_HOP = '35.191.0.1'

function request(headers: Record<string, string>): Request {
  return new Request('https://cybond.example.test/api/x', { headers })
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('clientIp', () => {
  it('skips one trusted hop by default: the entry left of the Google front end', () => {
    expect(DEFAULT_TRUSTED_PROXY_HOPS).toBe(1)
    expect(clientIp(request({ 'x-forwarded-for': `203.0.113.9, ${GOOGLE_HOP}` }))).toBe(
      '203.0.113.9',
    )
  })

  it('takes the rightmost entry with 0 hops', () => {
    vi.stubEnv('TRUSTED_PROXY_HOPS', '0')
    expect(clientIp(request({ 'x-forwarded-for': '6.6.6.6 , 203.0.113.9 ' }))).toBe('203.0.113.9')
  })

  it('takes the entry 1 hop from the right with 1 hop, trimmed', () => {
    vi.stubEnv('TRUSTED_PROXY_HOPS', '1')
    expect(clientIp(request({ 'x-forwarded-for': ` 203.0.113.9 ,${GOOGLE_HOP}` }))).toBe(
      '203.0.113.9',
    )
  })

  it('counts hops from the right, so spoofed entries on the left are never chosen', () => {
    vi.stubEnv('TRUSTED_PROXY_HOPS', '1')
    const spoofed = `6.6.6.6, 7.7.7.7, 203.0.113.9, ${GOOGLE_HOP}`
    expect(clientIp(request({ 'x-forwarded-for': spoofed }))).toBe('203.0.113.9')
    vi.stubEnv('TRUSTED_PROXY_HOPS', '2')
    expect(
      clientIp(request({ 'x-forwarded-for': `6.6.6.6, 203.0.113.9, 10.0.0.2, 10.0.0.3` })),
    ).toBe('203.0.113.9')
  })

  it('answers the shared bucket, never the leftmost entry, when the header is too short', () => {
    vi.stubEnv('TRUSTED_PROXY_HOPS', '1')
    expect(clientIp(request({ 'x-forwarded-for': GOOGLE_HOP }))).toBe('unknown')
    vi.stubEnv('TRUSTED_PROXY_HOPS', '3')
    expect(clientIp(request({ 'x-forwarded-for': `6.6.6.6, 203.0.113.9, ${GOOGLE_HOP}` }))).toBe(
      'unknown',
    )
  })

  it('answers the shared bucket when the chosen entry is blank', () => {
    vi.stubEnv('TRUSTED_PROXY_HOPS', '1')
    expect(clientIp(request({ 'x-forwarded-for': ` , ${GOOGLE_HOP}` }))).toBe('unknown')
  })

  it('answers one shared value when no address is forwarded', () => {
    expect(clientIp(request({}))).toBe('unknown')
    vi.stubEnv('TRUSTED_PROXY_HOPS', '0')
    expect(clientIp(request({ 'x-forwarded-for': ' ' }))).toBe('unknown')
  })

  it('ignores a client-sent x-vercel-forwarded-for: no host header outranks the chain', () => {
    const req = request({
      'x-vercel-forwarded-for': 'attacker-chosen',
      'x-forwarded-for': `6.6.6.6, 203.0.113.9, ${GOOGLE_HOP}`,
    })
    expect(clientIp(req)).toBe('203.0.113.9')
  })

  it('falls back to the default for a value src/env.ts would refuse at boot', () => {
    vi.stubEnv('TRUSTED_PROXY_HOPS', 'lots')
    expect(clientIp(request({ 'x-forwarded-for': `203.0.113.9, ${GOOGLE_HOP}` }))).toBe(
      '203.0.113.9',
    )
  })
})

describe('trustedProxyHopsSchema', () => {
  it('reads a whole number from 0 to the maximum', () => {
    expect(MAX_TRUSTED_PROXY_HOPS).toBe(5)
    expect(trustedProxyHopsSchema.parse('0')).toBe(0)
    expect(trustedProxyHopsSchema.parse(String(MAX_TRUSTED_PROXY_HOPS))).toBe(
      MAX_TRUSTED_PROXY_HOPS,
    )
  })

  it('defaults to one hop when unset', () => {
    expect(trustedProxyHopsSchema.parse(undefined)).toBe(DEFAULT_TRUSTED_PROXY_HOPS)
  })

  it.each(['0', '1', '2', '3', '4', '5'])('reads %j as that many hops', (value) => {
    expect(trustedProxyHopsSchema.parse(value)).toBe(Number(value))
  })

  it.each(['', '6', '10', '05', '-1', '+1', '1.5', '1e0', '0x1', 'one', ' 1', '1 ', ' 1x', '١'])(
    'refuses %j',
    (value) => {
      expect(trustedProxyHopsSchema.safeParse(value).success).toBe(false)
    },
  )

  it('names the allowed range in its error', () => {
    const result = trustedProxyHopsSchema.safeParse('6')
    expect(result.error?.issues[0]?.message).toBe(
      `TRUSTED_PROXY_HOPS must be a whole number from 0 to ${MAX_TRUSTED_PROXY_HOPS}`,
    )
  })
})
