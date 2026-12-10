import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_USER_TIME_ZONE,
  storedUserTimeZone,
  timeZoneOptions,
  userTimeZoneSchema,
  zoneToCapture,
} from './user-time-zone'

describe('userTimeZoneSchema', () => {
  it('stores the canonical IANA name the zone resolves to', () => {
    expect(userTimeZoneSchema.parse({ timeZone: 'America/New_York' })).toEqual({
      timeZone: 'America/New_York',
    })
    expect(userTimeZoneSchema.parse({ timeZone: 'asia/calcutta' })).toEqual({
      timeZone: 'Asia/Kolkata',
    })
    expect(userTimeZoneSchema.parse({ timeZone: 'US/Eastern' }).timeZone).toBe('America/New_York')
  })

  it.each(['Mars/Phobos', '', '+02:00', '-0500', 'UTC+2', 'x'.repeat(65)])(
    'refuses %j: an unknown zone or a raw offset',
    (timeZone) => {
      expect(userTimeZoneSchema.safeParse({ timeZone }).success).toBe(false)
    },
  )

  it('refuses a non-string zone and any other key, a user id above all', () => {
    expect(userTimeZoneSchema.safeParse({ timeZone: 5 }).success).toBe(false)
    expect(userTimeZoneSchema.safeParse({}).success).toBe(false)
    expect(
      userTimeZoneSchema.safeParse({ timeZone: 'Europe/Paris', userId: 'someone-else' }).success,
    ).toBe(false)
  })
})

describe('zoneToCapture', () => {
  it('captures the browser zone while the stored zone is the default', () => {
    expect(DEFAULT_USER_TIME_ZONE).toBe('UTC')
    expect(zoneToCapture('UTC', 'America/New_York')).toBe('America/New_York')
    expect(zoneToCapture('UTC', 'Asia/Calcutta')).toBe('Asia/Kolkata')
  })

  it('never replaces a zone the person already has', () => {
    expect(zoneToCapture('Europe/Paris', 'America/New_York')).toBeNull()
  })

  it.each([undefined, '', 'UTC', 'Etc/UTC', 'Mars/Phobos', '+02:00'])(
    'skips a browser zone of %j: no zone, or the default itself',
    (browser) => {
      expect(zoneToCapture('UTC', browser)).toBeNull()
    },
  )
})

describe('storedUserTimeZone', () => {
  it('reads a stored zone in its canonical spelling, the default when it names none', () => {
    expect(storedUserTimeZone('America/New_York')).toBe('America/New_York')
    expect(storedUserTimeZone('Asia/Calcutta')).toBe('Asia/Kolkata')
    expect(storedUserTimeZone('Mars/Phobos')).toBe('UTC')
    expect(storedUserTimeZone('+02:00')).toBe('UTC')
    expect(storedUserTimeZone(undefined)).toBe('UTC')
  })
})

describe('timeZoneOptions', () => {
  afterEach(() => vi.restoreAllMocks())

  it("lists Intl's zones in canonical spelling, sorted, once each, with UTC", () => {
    const options = timeZoneOptions('UTC')
    expect(options).toContain('UTC')
    expect(options).toContain('America/New_York')
    expect(options).toContain('Asia/Kolkata')
    expect(options).not.toContain('Asia/Calcutta')
    expect(new Set(options).size).toBe(options.length)
    expect([...options].sort()).toEqual(options)
    expect(options.length).toBeGreaterThan(300)
  })

  it('drops a listed value that names no zone, so no option can fail to save', () => {
    vi.spyOn(Intl, 'supportedValuesOf').mockReturnValueOnce(['Mars/Phobos', 'Europe/Paris'])
    expect(timeZoneOptions('UTC')).toEqual(['Europe/Paris', 'UTC'])
  })

  it('keeps the current zone even when Intl does not list it', () => {
    expect(timeZoneOptions('Etc/GMT-2')).toContain('Etc/GMT-2')
  })
})
