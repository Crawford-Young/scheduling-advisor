export const GOOGLE_CALENDAR_SCOPES: readonly string[] = [
  'https://www.googleapis.com/auth/calendar.events.owned',
]

/** No longer requested; may still sit in stored scope strings of earlier connections. */
export const LEGACY_CALENDAR_SCOPES: readonly string[] = [
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/calendar.freebusy',
]

export const BASE_SIGNIN_SCOPE = 'openid email profile'

export const CALENDAR_CONNECT_SCOPE = `${BASE_SIGNIN_SCOPE} ${GOOGLE_CALENDAR_SCOPES.join(' ')}`

/**
 * Google Calendar import (cybond-specs#44): read the events of the calendars a
 * person picks, and list those calendars for the picker. Both are SENSITIVE in
 * Google's classification, so until the app passes Google's verification only
 * listed test users can grant them. Requested only by the import connect, never
 * by the insert-only connect above.
 */
export const GOOGLE_IMPORT_SCOPES: readonly string[] = [
  'https://www.googleapis.com/auth/calendar.events.readonly',
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
]

/** The insert connect's scope plus the read scopes; still holds `openid` (the override replaces). */
export const CALENDAR_IMPORT_CONNECT_SCOPE = `${CALENDAR_CONNECT_SCOPE} ${GOOGLE_IMPORT_SCOPES.join(' ')}`

function tokens(scope: string | null | undefined): string[] {
  return scope ? scope.split(' ').filter(Boolean) : []
}

export function hasCalendarScopes(scope: string | null | undefined): boolean {
  const present = new Set(tokens(scope))
  return GOOGLE_CALENDAR_SCOPES.every((s) => present.has(s))
}

/** True when both import read scopes are granted (the insert scope is checked on its own). */
export function hasImportScopes(scope: string | null | undefined): boolean {
  const present = new Set(tokens(scope))
  return GOOGLE_IMPORT_SCOPES.every((s) => present.has(s))
}

/**
 * True when any calendar permission was ever granted, whether or not it still
 * works here: every one of them starts with the broad `auth/calendar`.
 */
export function hasAnyCalendarScope(scope: string | null | undefined): boolean {
  return tokens(scope).some((s) => s.startsWith('https://www.googleapis.com/auth/calendar'))
}

export function stripCalendarScopes(scope: string | null): string {
  const calendar = new Set([
    ...GOOGLE_CALENDAR_SCOPES,
    ...GOOGLE_IMPORT_SCOPES,
    ...LEGACY_CALENDAR_SCOPES,
  ])
  return tokens(scope)
    .filter((s) => !calendar.has(s))
    .join(' ')
}

export function mergeScopes(existing: string | null, incoming: string | null | undefined): string {
  const merged = tokens(existing)
  const seen = new Set(merged)
  for (const s of tokens(incoming)) {
    if (!seen.has(s)) {
      merged.push(s)
      seen.add(s)
    }
  }
  return merged.join(' ')
}
