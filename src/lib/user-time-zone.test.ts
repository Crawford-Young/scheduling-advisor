import { afterEach, describe, expect, it, vi } from 'vitest'
import { CHOSEN_UTC_TIME_ZONE, DEFAULT_USER_TIME_ZONE } from './stored-time-zone'
import {
  settingsTimeZone,
  storedZoneFor,
  timeZoneOptions,
  UNSET_TIME_ZONE,
  userTimeZoneSchema,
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

describe('storedZoneFor', () => {
  it("stores a picked UTC as 'Etc/UTC', so the capture never takes it for unset", () => {
    expect(storedZoneFor('UTC')).toBe(CHOSEN_UTC_TIME_ZONE)
    expect(storedZoneFor('Europe/Paris')).toBe('Europe/Paris')
  })
})

describe('settingsTimeZone', () => {
  it('reads a stored zone in its canonical spelling', () => {
    expect(settingsTimeZone('America/New_York')).toBe('America/New_York')
    expect(settingsTimeZone('Asia/Calcutta')).toBe('Asia/Kolkata')
  })

  it("shows a chosen UTC ('Etc/UTC') as UTC", () => {
    expect(settingsTimeZone(CHOSEN_UTC_TIME_ZONE)).toBe('UTC')
  })

  it.each([DEFAULT_USER_TIME_ZONE, 'Mars/Phobos', '+02:00', undefined])(
    'reads %j as unset, so picking UTC still saves a choice',
    (value) => {
      expect(settingsTimeZone(value)).toBe(UNSET_TIME_ZONE)
    },
  )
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

  it('adds no option for an unset zone', () => {
    vi.spyOn(Intl, 'supportedValuesOf').mockReturnValueOnce(['Europe/Paris'])
    expect(timeZoneOptions(UNSET_TIME_ZONE)).toEqual(['Europe/Paris', 'UTC'])
  })
})
