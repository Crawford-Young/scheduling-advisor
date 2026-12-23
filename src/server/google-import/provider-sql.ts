import { like, notLike, type SQL } from 'drizzle-orm'
import type { PgColumn } from 'drizzle-orm/pg-core'
import { OUTLOOK_ID_PREFIX, type CalendarProvider } from '@/lib/calendar-provider'

/** `calendar-provider.ts`'s `providerOf`, as a condition on a stored calendar id. */
export function calendarOf(provider: CalendarProvider, calendarId: PgColumn): SQL {
  // The prefix has no character LIKE reads as a wildcard.
  const outlooks = `${OUTLOOK_ID_PREFIX}%`
  return provider === 'outlook' ? like(calendarId, outlooks) : notLike(calendarId, outlooks)
}
