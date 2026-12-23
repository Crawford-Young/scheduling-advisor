import type { CalendarProvider } from '@/lib/calendar-provider'
import {
  getGoogleEvent,
  listGoogleCalendars,
  listGoogleEvents,
  listGoogleEventsByUid,
  listGoogleInstances,
  type GetGoogleEventArgs,
  type GoogleCalendarListEntry,
  type GoogleEvent,
  type ListGoogleEventsArgs,
  type ListGoogleEventsByUidArgs,
  type ListGoogleInstancesArgs,
  type SyncTokenExpired,
} from '@/server/services/impl/google-calendar-read'

// The one way the import reads a calendar service (cybond-specs#62). Every
// provider answers in Google's shapes, so there is one planner and one writer;
// what differs between providers is behind this interface. Plain server-only,
// never 'use server' and never client-reachable: a reader acts for the `userId`
// it was made for. Model: docs/agents/google-import.md.

/** What a calendar's list answers. */
export interface CalendarEvents {
  readonly kind: 'events'
  readonly events: readonly GoogleEvent[]
  /** Where the next run lists from; null when the provider's every list is a full one. */
  readonly nextSyncToken: string | null
}

/**
 * One person's calendars at one provider. A calendar's id is the stored one
 * (`calendar-provider.ts`) both ways: the reader gives the provider its own.
 * A page that fails throws: it never answers as a shorter list.
 */
export interface CalendarReader {
  readonly listCalendars: () => Promise<readonly GoogleCalendarListEntry[]>
  readonly listEvents: (args: ListGoogleEventsArgs) => Promise<CalendarEvents | SyncTokenExpired>
  readonly listEventsByUid: (args: ListGoogleEventsByUidArgs) => Promise<readonly GoogleEvent[]>
  readonly getEvent: (args: GetGoogleEventArgs) => Promise<GoogleEvent | null>
  readonly listInstances: (args: ListGoogleInstancesArgs) => Promise<readonly GoogleEvent[]>
}

function googleReader(userId: string): CalendarReader {
  return {
    listCalendars: () => listGoogleCalendars(userId),
    listEvents: (args) => listGoogleEvents(userId, args),
    listEventsByUid: (args) => listGoogleEventsByUid(userId, args),
    getEvent: (args) => getGoogleEvent(userId, args),
    listInstances: (args) => listGoogleInstances(userId, args),
  }
}

const READERS: Readonly<Record<CalendarProvider, (userId: string) => CalendarReader>> = {
  google: googleReader,
  outlook: () => {
    throw new Error('Outlook calendars cannot be read yet')
  },
}

/** `userId`'s calendars at `provider`. Reads nothing until it is asked. */
export function readerFor(userId: string, provider: CalendarProvider): CalendarReader {
  return READERS[provider](userId)
}
