import { describe, expect, it } from 'vitest'
import { ipBucket } from '@/lib/client-ip'

describe('ipBucket', () => {
  it('returns IPv4 unchanged', () => {
    expect(ipBucket('203.0.113.9')).toBe('203.0.113.9')
  })

  it('collapses IPv6 to its /64', () => {
    expect(ipBucket('2001:db8:1:2:3:4:5:6')).toBe('2001:db8:1:2::/64')
  })

  it('reads an IPv4-mapped address as that IPv4', () => {
    expect(ipBucket('::ffff:1.2.3.4')).toBe('1.2.3.4')
    expect(ipBucket('::ffff:255.255.0.1')).toBe('255.255.0.1')
  })

  it('accepts a dotted tail only in the last position', () => {
    expect(ipBucket('64:ff9b::1.2.3.4')).toBe('64:ff9b:0:0::/64')
  })

  it('does not key a dotted head as a valid /64', () => {
    expect(ipBucket('1.2.3.4::1.2.3.4')).toBe('1.2.3.4::1.2.3.4')
    expect(ipBucket('1.2.3.4::')).toBe('1.2.3.4::')
  })

  it('passes unparseable input through', () => {
    expect(ipBucket('1:2:3')).toBe('1:2:3')
    expect(ipBucket('::1.2.3.256')).toBe('::1.2.3.256')
    expect(ipBucket('1::2::3')).toBe('1::2::3')
  })

  it('rejects an address with no room for the :: fill', () => {
    expect(ipBucket('1:2:3:4:5:6:7::8')).toBe('1:2:3:4:5:6:7::8')
  })
})
