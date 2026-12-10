import { describe, expect, it } from 'vitest'
import { CHOSEN_UTC_TIME_ZONE, DEFAULT_USER_TIME_ZONE, zoneToCapture } from './stored-time-zone'

describe('the two UTC values of users.timezone', () => {
  it("keeps the unset default and a chosen UTC apart: 'UTC' and 'Etc/UTC'", () => {
    expect(DEFAULT_USER_TIME_ZONE).toBe('UTC')
    expect(CHOSEN_UTC_TIME_ZONE).toBe('Etc/UTC')
  })
})

describe('zoneToCapture', () => {
  it('captures the browser zone while the stored zone is the default', () => {
    expect(zoneToCapture('UTC', 'America/New_York')).toBe('America/New_York')
    // Any spelling Intl accepts is sent; the action stores the canonical one.
    expect(zoneToCapture('UTC', 'Asia/Calcutta')).not.toBeNull()
  })

  it('never replaces a zone the person already has, a chosen UTC included', () => {
    expect(zoneToCapture('Europe/Paris', 'America/New_York')).toBeNull()
    expect(zoneToCapture('Etc/UTC', 'America/New_York')).toBeNull()
  })

  it.each([undefined, '', 'UTC', 'Etc/UTC', 'GMT', 'Mars/Phobos', '+02:00', '-0500'])(
    'skips a browser zone of %j: no zone, an offset, or UTC itself',
    (browser) => {
      expect(zoneToCapture('UTC', browser)).toBeNull()
    },
  )
})
