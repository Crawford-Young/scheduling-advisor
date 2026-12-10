import { afterEach, describe, expect, it, vi } from 'vitest'
import { clientIp } from '@/lib/client-ip'

function request(headers: Record<string, string>): Request {
  return new Request('https://cybond.example.test/api/x', { headers })
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('clientIp', () => {
  it('prefers the Vercel-set client address on Vercel', () => {
    vi.stubEnv('VERCEL', '1')
    const req = request({
      'x-vercel-forwarded-for': '198.51.100.7',
      'x-forwarded-for': '6.6.6.6, 198.51.100.8',
    })
    expect(clientIp(req)).toBe('198.51.100.7')
  })

  it('falls back to the forwarded chain on Vercel when the Vercel header is missing', () => {
    vi.stubEnv('VERCEL', '1')
    expect(clientIp(request({ 'x-forwarded-for': '6.6.6.6, 203.0.113.9' }))).toBe('203.0.113.9')
  })

  it('ignores a client-sent x-vercel-forwarded-for off Vercel', () => {
    vi.stubEnv('VERCEL', '')
    const req = request({
      'x-vercel-forwarded-for': 'attacker-chosen',
      'x-forwarded-for': '6.6.6.6, 203.0.113.9',
    })
    expect(clientIp(req)).toBe('203.0.113.9')
  })

  it('takes the platform-appended (rightmost) forwarded entry, never the client-supplied one', () => {
    expect(clientIp(request({ 'x-forwarded-for': '6.6.6.6 , 203.0.113.9 ' }))).toBe('203.0.113.9')
  })

  it('answers one shared value when no address is forwarded', () => {
    expect(clientIp(request({}))).toBe('unknown')
    expect(clientIp(request({ 'x-forwarded-for': ' ' }))).toBe('unknown')
  })
})
