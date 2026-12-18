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

  describe('IPv6 normalisation', () => {
    const viaXff = (ip: string): string => clientIp(request({ 'x-forwarded-for': ip }))

    it('keys a full IPv6 address by its /64 prefix', () => {
      expect(viaXff('2001:0db8:85a3:0001:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:85a3:1::/64')
    })

    it('gives every address in one /64 the same key, and other /64s another', () => {
      const a = viaXff('2001:db8:1:2:1111:2222:3333:4444')
      expect(viaXff('2001:db8:1:2::9')).toBe(a)
      expect(viaXff('2001:DB8:1:2:ffff:ffff:ffff:ffff')).toBe(a)
      expect(viaXff('2001:db8:1:3::1')).not.toBe(a)
    })

    it('expands compressed forms', () => {
      expect(viaXff('2001:db8::1')).toBe('2001:db8:0:0::/64')
      expect(viaXff('::1')).toBe('0:0:0:0::/64')
      expect(viaXff('::')).toBe('0:0:0:0::/64')
      expect(viaXff('2001:db8:1:2:3:4::')).toBe('2001:db8:1:2::/64')
    })

    it('treats an IPv4-mapped address as that IPv4', () => {
      expect(viaXff('::ffff:1.2.3.4')).toBe('1.2.3.4')
      expect(viaXff('::FFFF:1.2.3.4')).toBe('1.2.3.4')
      expect(viaXff('0:0:0:0:0:ffff:102:304')).toBe('1.2.3.4')
    })

    it('handles a dotted tail on a non-mapped address and zone ids and brackets', () => {
      expect(viaXff('64:ff9b::1.2.3.4')).toBe('64:ff9b:0:0::/64')
      expect(viaXff('fe80::1%eth0')).toBe('fe80:0:0:0::/64')
      expect(viaXff('[2001:db8::1]')).toBe('2001:db8:0:0::/64')
    })

    it('leaves IPv4 and unparseable input unchanged', () => {
      expect(viaXff('203.0.113.9')).toBe('203.0.113.9')
      for (const bad of [
        'not-an-ip',
        '1:2:3',
        '1::2::3',
        '1:2:3:4:5:6:7:8:9',
        '1:2:3:4:5:6:7::8',
        'g::1',
        '12345::1',
        '::ffff:1.2.3',
        '::ffff:1.2.3.999',
        '::ffff:1.2.3.4.5',
        '1.2.3.4::1',
        '::1.2.x.4',
        '::1.2.3.4:5',
      ]) {
        expect(viaXff(bad)).toBe(bad)
      }
    })

    it('normalises the Vercel header too', () => {
      vi.stubEnv('VERCEL', '1')
      expect(clientIp(request({ 'x-vercel-forwarded-for': '2001:db8::5' }))).toBe(
        '2001:db8:0:0::/64',
      )
    })
  })
})
