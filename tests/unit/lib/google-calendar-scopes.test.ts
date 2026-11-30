import { describe, it, expect } from 'vitest'
import {
  GOOGLE_CALENDAR_SCOPES,
  CALENDAR_CONNECT_SCOPE,
  hasCalendarScopes,
  stripCalendarScopes,
  mergeScopes,
  LEGACY_CALENDAR_SCOPES,
} from '@/lib/google-calendar-scopes'

const EVENTS = 'https://www.googleapis.com/auth/calendar.events'
const FREEBUSY = 'https://www.googleapis.com/auth/calendar.freebusy'

describe('google-calendar-scopes', () => {
  it('connect scope contains base + the events scope only', () => {
    for (const s of ['openid', 'email', 'profile', EVENTS]) {
      expect(CALENDAR_CONNECT_SCOPE.split(' ')).toContain(s)
    }
    expect(CALENDAR_CONNECT_SCOPE).not.toContain('freebusy')
  })
  it('hasCalendarScopes requires the events scope; legacy freebusy is tolerated', () => {
    expect(hasCalendarScopes(`openid ${EVENTS} ${FREEBUSY}`)).toBe(true)
    expect(hasCalendarScopes(`openid ${EVENTS}`)).toBe(true)
    expect(hasCalendarScopes(`openid ${FREEBUSY}`)).toBe(false)
    expect(hasCalendarScopes(null)).toBe(false)
    expect(hasCalendarScopes(undefined)).toBe(false)
  })
  it('stripCalendarScopes removes calendar scopes (including legacy freebusy), keeps order', () => {
    expect(stripCalendarScopes(`openid email ${EVENTS} profile ${FREEBUSY}`)).toBe(
      'openid email profile',
    )
    expect(stripCalendarScopes(null)).toBe('')
  })
  it('mergeScopes unions with existing order first', () => {
    expect(mergeScopes('openid email', `email profile ${EVENTS}`)).toBe(
      `openid email profile ${EVENTS}`,
    )
    expect(mergeScopes(null, 'openid')).toBe('openid')
    expect(mergeScopes('openid', null)).toBe('openid')
    expect(mergeScopes('openid', undefined)).toBe('openid')
  })
  it('requests only the events scope', () => {
    expect(GOOGLE_CALENDAR_SCOPES).toEqual([EVENTS])
  })
  it('lists freebusy as a legacy scope', () => {
    expect(LEGACY_CALENDAR_SCOPES).toEqual([FREEBUSY])
  })
})
