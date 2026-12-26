// Which calendar service an imported calendar comes from (cybond-specs#62).
// The import tables hold every provider's calendars, and only the stored
// calendar id says whose each one is: an Outlook id is stored behind a prefix,
// a Google id as Google gives it. This module is the one place that knows the
// prefix; SQL reads it through src/server/google-import/provider-sql.ts.
// Pure and client-safe. Rules: docs/agents/outlook-import.md.

export const CALENDAR_PROVIDERS = ['google', 'outlook'] as const
export type CalendarProvider = (typeof CALENDAR_PROVIDERS)[number]

/** The name the person knows each provider's calendar by. */
export const PROVIDER_NAMES: Readonly<Record<CalendarProvider, string>> = {
  google: 'Google',
  outlook: 'Outlook',
}

/** No Google calendar id has a colon: each is an address or a group address. */
export const OUTLOOK_ID_PREFIX = 'outlook:'

/** Whose calendar a stored id is. */
export function providerOf(calendarId: string): CalendarProvider {
  return calendarId.startsWith(OUTLOOK_ID_PREFIX) ? 'outlook' : 'google'
}

/** The id the import tables hold for the calendar `provider` calls `id`. */
export function storedCalendarId(provider: CalendarProvider, id: string): string {
  return provider === 'outlook' ? `${OUTLOOK_ID_PREFIX}${id}` : id
}

/** The provider's own id for one of its stored calendars. Throws on another provider's. */
export function calendarIdAt(provider: CalendarProvider, calendarId: string): string {
  if (providerOf(calendarId) !== provider) throw new Error(`Not a calendar of ${provider}`)
  return provider === 'outlook' ? calendarId.slice(OUTLOOK_ID_PREFIX.length) : calendarId
}
