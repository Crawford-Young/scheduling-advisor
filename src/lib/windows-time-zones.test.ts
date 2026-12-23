import { describe, expect, it } from 'vitest'
import { ianaZoneOf } from './windows-time-zones'

describe('ianaZoneOf', () => {
  it.each([
    ['Pacific Standard Time', 'America/Los_Angeles'],
    ['pacific standard time', 'America/Los_Angeles'],
    ['GMT Standard Time', 'Europe/London'],
    ['W. Europe Standard Time', 'Europe/Berlin'],
    ['Alaskan Standard Time', 'America/Anchorage'],
    // CLDR keeps the old spelling; a series stores the current one.
    ['India Standard Time', 'Asia/Kolkata'],
    // An IANA name passes through.
    ['Europe/Paris', 'Europe/Paris'],
  ])('reads %s as %s', (name, zone) => {
    expect(ianaZoneOf(name)).toBe(zone)
  })

  it.each(['UTC', 'tzone://Microsoft/Utc'])('reads %s as UTC', (name) => {
    expect(ianaZoneOf(name)).toMatch(/^(Etc\/)?UTC$/)
  })

  it.each(['', null, undefined, 'tzone://Microsoft/Custom', 'Customized Time Zone', '+02:00'])(
    'names no zone for %s',
    (name) => {
      expect(ianaZoneOf(name)).toBeNull()
    },
  )
})
