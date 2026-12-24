import { describe, it, expect } from 'vitest'
import {
  GOOGLE_CALENDAR_SCOPES,
  CALENDAR_CONNECT_SCOPE,
  hasAnyCalendarScope,
  hasCalendarScopes,
  stripCalendarScopes,
  mergeScopes,
  LEGACY_CALENDAR_SCOPES,
  GOOGLE_IMPORT_SCOPES,
  CALENDAR_IMPORT_CONNECT_SCOPE,
  hasImportScopes,
} from '@/lib/google-calendar-scopes'

const OWNED = 'https://www.googleapis.com/auth/calendar.events.owned'
const EVENTS = 'https://www.googleapis.com/auth/calendar.events'
const FREEBUSY = 'https://www.googleapis.com/auth/calendar.freebusy'
const EVENTS_READ = 'https://www.googleapis.com/auth/calendar.events.readonly'
const LIST_READ = 'https://www.googleapis.com/auth/calendar.calendarlist.readonly'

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
  it.each([OWNED, EVENTS, FREEBUSY, EVENTS_READ, LIST_READ, OWNED.replace('.events.owned', '')])(
    'hasAnyCalendarScope counts %s on its own',
    (scope) => expect(hasAnyCalendarScope(`openid ${scope}`)).toBe(true),
  )
  it('hasAnyCalendarScope is false for a plain sign-in', () => {
    expect(hasAnyCalendarScope('openid email profile')).toBe(false)
    expect(hasAnyCalendarScope(null)).toBe(false)
    expect(hasAnyCalendarScope(undefined)).toBe(false)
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

  describe('import scopes (cybond-specs#44)', () => {
    it('are the events and calendar-list read scopes, nothing broader', () => {
      expect(GOOGLE_IMPORT_SCOPES).toEqual([EVENTS_READ, LIST_READ])
    })
    it('the import connect keeps openid and the insert scope, and adds both read scopes', () => {
      // OIDC trap: a scope override REPLACES the default set, so openid must be in it.
      expect(CALENDAR_IMPORT_CONNECT_SCOPE.split(' ')).toEqual([
        'openid',
        'email',
        'profile',
        OWNED,
        EVENTS_READ,
        LIST_READ,
      ])
    })
    it('the insert-only connect asks for no read scope', () => {
      const requested = CALENDAR_CONNECT_SCOPE.split(' ')
      expect(requested).not.toContain(EVENTS_READ)
      expect(requested).not.toContain(LIST_READ)
    })
    it('hasImportScopes needs both read scopes', () => {
      expect(hasImportScopes(`openid ${OWNED} ${EVENTS_READ} ${LIST_READ}`)).toBe(true)
      expect(hasImportScopes(`${LIST_READ} ${EVENTS_READ}`)).toBe(true)
      expect(hasImportScopes(`openid ${OWNED} ${EVENTS_READ}`)).toBe(false)
      expect(hasImportScopes(`openid ${OWNED} ${LIST_READ}`)).toBe(false)
      expect(hasImportScopes(null)).toBe(false)
      expect(hasImportScopes(undefined)).toBe(false)
    })
    it('the read scopes alone do not make the insert connection', () => {
      expect(hasCalendarScopes(`openid ${EVENTS_READ} ${LIST_READ}`)).toBe(false)
    })
    it('stripCalendarScopes removes the read scopes too, so disconnect stops import', () => {
      expect(stripCalendarScopes(`openid ${OWNED} ${EVENTS_READ} email ${LIST_READ}`)).toBe(
        'openid email',
      )
    })
  })
})
