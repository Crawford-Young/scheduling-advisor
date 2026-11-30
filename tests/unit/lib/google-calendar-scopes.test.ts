import { describe, it, expect } from 'vitest'
import {
  GOOGLE_CALENDAR_SCOPES,
  CALENDAR_CONNECT_SCOPE,
  hasCalendarScopes,
  stripCalendarScopes,
  mergeScopes,
  LEGACY_CALENDAR_SCOPES,
} from '@/lib/google-calendar-scopes'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS = 'https://www.googleapis.com/auth/calendar.events'
const FREEBUSY = 'https://www.googleapis.com/auth/calendar.freebusy'

describe('google-calendar-scopes', () => {
  it('connect scope contains base + the owned-events scope only', () => {
    const requested = CALENDAR_CONNECT_SCOPE.split(' ')
    for (const s of ['openid', 'email', 'profile', OWNED]) {
      expect(requested).toContain(s)
    }
    expect(requested).not.toContain(EVENTS)
    expect(requested).not.toContain(FREEBUSY)
  })
  it('hasCalendarScopes requires the owned-events scope', () => {
    expect(hasCalendarScopes(`openid ${OWNED}`)).toBe(true)
    expect(hasCalendarScopes(`openid ${OWNED} ${FREEBUSY}`)).toBe(true)
    expect(hasCalendarScopes(`openid ${FREEBUSY}`)).toBe(false)
    expect(hasCalendarScopes(null)).toBe(false)
    expect(hasCalendarScopes(undefined)).toBe(false)
  })
  it('an old calendar.events-only grant reads as not connected', () => {
    expect(hasCalendarScopes(`openid email profile ${EVENTS}`)).toBe(false)
    expect(hasCalendarScopes(`openid email profile ${EVENTS} ${FREEBUSY}`)).toBe(false)
  })
  it('a reconnect listing both the old and the new scope reads as connected', () => {
    expect(hasCalendarScopes(`openid email profile ${EVENTS} ${OWNED}`)).toBe(true)
  })
  it('stripCalendarScopes removes owned, events and freebusy, keeps order', () => {
    expect(stripCalendarScopes(`openid ${OWNED} email ${EVENTS} profile ${FREEBUSY}`)).toBe(
      'openid email profile',
    )
    expect(stripCalendarScopes(null)).toBe('')
  })
  it('mergeScopes unions with existing order first', () => {
    expect(mergeScopes('openid email', `email profile ${OWNED}`)).toBe(
      `openid email profile ${OWNED}`,
    )
    expect(mergeScopes(null, 'openid')).toBe('openid')
    expect(mergeScopes('openid', null)).toBe('openid')
    expect(mergeScopes('openid', undefined)).toBe('openid')
  })
  it('requests only the owned-events scope', () => {
    expect(GOOGLE_CALENDAR_SCOPES).toEqual([OWNED])
  })
  it('lists events and freebusy as legacy scopes', () => {
    expect([...LEGACY_CALENDAR_SCOPES].sort()).toEqual([EVENTS, FREEBUSY].sort())
  })
})
