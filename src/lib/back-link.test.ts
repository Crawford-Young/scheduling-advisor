import { describe, expect, it } from 'vitest'
import { BACK_TO_CALENDAR, BACK_TO_CHECK_IN, BACK_TO_ME, backTargetFor } from './back-link'

describe('backTargetFor (#804)', () => {
  it('names the parents a page can go back to', () => {
    expect(BACK_TO_ME).toEqual({ href: '/me', label: 'Me' })
    expect(BACK_TO_CALENDAR).toEqual({ href: '/calendar', label: 'Calendar' })
  })

  it('goes back to the daily check-in for ?from=check-in (cybond-specs#55)', () => {
    expect(BACK_TO_CHECK_IN).toEqual({ href: '/check-in', label: 'Daily check-in' })
    expect(backTargetFor('check-in')).toBe(BACK_TO_CHECK_IN)
  })

  it('goes back to the page a link said it came from', () => {
    expect(backTargetFor('calendar')).toBe(BACK_TO_CALENDAR)
    expect(backTargetFor('me')).toBe(BACK_TO_ME)
  })

  // A page reached from the sidebar has no origin, so it has no back link.
  it('names no target with no origin', () => {
    expect(backTargetFor(undefined)).toBeNull()
    expect(backTargetFor('')).toBeNull()
  })

  // The value comes from the address bar, so only a named origin is followed:
  // never an arbitrary path or another site.
  it('names no target for an origin it does not know, a path or another site', () => {
    for (const from of [
      'events',
      '/settings',
      'https://example.test',
      '//example.test',
      'toString',
    ]) {
      expect(backTargetFor(from)).toBeNull()
    }
  })

  it('reads the first of a repeated origin', () => {
    expect(backTargetFor(['calendar', 'me'])).toBe(BACK_TO_CALENDAR)
    expect(backTargetFor([])).toBeNull()
  })
})
