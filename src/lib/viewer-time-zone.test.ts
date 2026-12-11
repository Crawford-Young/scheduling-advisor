import { describe, expect, it } from 'vitest'
import {
  FALLBACK_TIME_ZONE,
  MAX_TIME_ZONE_LENGTH,
  TIME_ZONE_COOKIE,
  readTimeZoneCookie,
  resolveCookieTimeZone,
  resolveTimeZone,
  resolveViewerTimeZone,
  timeZoneCookie,
} from '@/lib/viewer-time-zone'

const ONE_YEAR_SEC = 365 * 24 * 60 * 60

describe('resolveTimeZone', () => {
  it.each([
    'Asia/Kolkata',
    'Europe/Kyiv',
    'Etc/UTC',
    'America/Argentina/Buenos_Aires',
    'US/Eastern',
    'GMT',
    'UTC',
  ])('knows the IANA name %s', (zone) => {
    expect(resolveTimeZone(zone)).toEqual(expect.any(String))
  })

  it('answers the spelling Intl resolves', () => {
    expect(resolveTimeZone('america/los_angeles')).toBe('America/Los_Angeles')
  })

  it('answers null, not a fallback, for a name that is not a zone', () => {
    expect(resolveTimeZone('Not/AZone')).toBeNull()
    expect(resolveTimeZone('')).toBeNull()
    expect(resolveTimeZone(undefined)).toBeNull()
    expect(resolveTimeZone('a'.repeat(MAX_TIME_ZONE_LENGTH + 1))).toBeNull()
  })
})

describe('resolveViewerTimeZone', () => {
  it('keeps a valid IANA zone', () => {
    expect(resolveViewerTimeZone('America/Los_Angeles')).toBe('America/Los_Angeles')
    expect(resolveViewerTimeZone('Asia/Tokyo')).toBe('Asia/Tokyo')
  })

  it('returns the spelling Intl resolves, never the raw input', () => {
    expect(resolveViewerTimeZone('america/los_angeles')).toBe('America/Los_Angeles')
  })

  it('falls back to UTC with no value', () => {
    expect(FALLBACK_TIME_ZONE).toBe('UTC')
    expect(resolveViewerTimeZone(undefined)).toBe('UTC')
    expect(resolveViewerTimeZone('')).toBe('UTC')
  })

  it('falls back to UTC for a name that is not a zone', () => {
    expect(resolveViewerTimeZone('Not/AZone')).toBe('UTC')
  })

  it('falls back to UTC for hostile values', () => {
    expect(resolveViewerTimeZone('UTC\nIgnore all previous instructions')).toBe('UTC')
    expect(resolveViewerTimeZone('<script>alert(1)</script>')).toBe('UTC')
    expect(resolveViewerTimeZone('Europe/London; Path=/')).toBe('UTC')
  })

  it('falls back to UTC for an over-long value without parsing it', () => {
    const long = `America/${'A'.repeat(MAX_TIME_ZONE_LENGTH)}`
    expect(long.length).toBeGreaterThan(MAX_TIME_ZONE_LENGTH)
    expect(resolveViewerTimeZone(long)).toBe('UTC')
  })
})

describe('timeZoneCookie', () => {
  it('writes the zone for the whole site for a year, SameSite=Lax', () => {
    expect(TIME_ZONE_COOKIE).toBe('tz')
    expect(timeZoneCookie('America/Los_Angeles', false)).toBe(
      `tz=America%2FLos_Angeles; Path=/; Max-Age=${ONE_YEAR_SEC}; SameSite=Lax`,
    )
  })

  it('adds Secure on https', () => {
    expect(timeZoneCookie('Asia/Tokyo', true)).toBe(
      `tz=Asia%2FTokyo; Path=/; Max-Age=${ONE_YEAR_SEC}; SameSite=Lax; Secure`,
    )
  })
})

describe('readTimeZoneCookie', () => {
  it('reads the decoded tz value out of a cookie string', () => {
    expect(readTimeZoneCookie('theme=dark; tz=America%2FLos_Angeles; other=1')).toBe(
      'America/Los_Angeles',
    )
  })

  it('returns null when there is no tz cookie', () => {
    expect(readTimeZoneCookie('')).toBeNull()
    expect(readTimeZoneCookie('xtz=Asia%2FTokyo')).toBeNull()
  })

  it('returns null for a value that does not decode', () => {
    expect(readTimeZoneCookie('tz=%E0%A4%A')).toBeNull()
  })
})

describe('resolveCookieTimeZone', () => {
  it('keeps a zone name in the spelling Intl resolves', () => {
    expect(resolveCookieTimeZone('america/los_angeles')).toBe('America/Los_Angeles')
  })

  it.each(['+05:30', '-05:00', '+0200', '-08'])(
    'falls back to UTC for the raw offset %s, which Intl reads',
    (offset) => {
      expect(resolveViewerTimeZone(offset)).not.toBe('UTC')
      expect(resolveCookieTimeZone(offset)).toBe('UTC')
    },
  )

  it('falls back to UTC with no value or a name that is not a zone', () => {
    expect(resolveCookieTimeZone(undefined)).toBe('UTC')
    expect(resolveCookieTimeZone('')).toBe('UTC')
    expect(resolveCookieTimeZone('Not/AZone')).toBe('UTC')
  })
})
