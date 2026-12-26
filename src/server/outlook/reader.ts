import { calendarIdAt, storedCalendarId } from '@/lib/calendar-provider'
import type { CalendarReader } from '@/server/google-import/reader'
import {
  confirmOutlookEvents,
  getOutlookEvent,
  listOutlookCalendars,
  listOutlookEvents,
  listOutlookEventsByUid,
  listOutlookInstances,
} from '@/server/outlook/graph'

// Outlook behind the import's one reader (cybond-specs#62). Plain server-only,
// never 'use server' and never client-reachable. It takes where to get a live
// access token, not whose: the caller binds that to one person. Stored calendar
// ids come in and go out; Graph only ever sees its own.
// Model: docs/agents/outlook-import.md.

const graphId = (calendarId: string): string => calendarIdAt('outlook', calendarId)

/** One mailbox's calendars, a token asked for on each read: one run can outlive a token. */
export function outlookReader(accessToken: () => Promise<string>): CalendarReader {
  return {
    listCalendars: async () => {
      const calendars = await listOutlookCalendars(await accessToken())
      return calendars.map((entry) => ({
        ...entry,
        id: entry.id && storedCalendarId('outlook', entry.id),
      }))
    },
    // Every read is a full one: Graph has no change feed over a calendar's series.
    listEvents: async ({ calendarId, now }) => ({
      kind: 'events',
      events: await listOutlookEvents(await accessToken(), {
        calendarId: graphId(calendarId),
        now,
      }),
      nextSyncToken: null,
    }),
    listEventsByUid: async ({ calendarId, iCalUID }) =>
      listOutlookEventsByUid(await accessToken(), { calendarId: graphId(calendarId), iCalUID }),
    getEvent: async ({ calendarId, eventId }) =>
      getOutlookEvent(await accessToken(), { calendarId: graphId(calendarId), eventId }),
    listInstances: async ({ calendarId, ...args }) =>
      listOutlookInstances(await accessToken(), { calendarId: graphId(calendarId), ...args }),
    confirmAbsent: async ({ calendarId, ...args }) =>
      confirmOutlookEvents(await accessToken(), { calendarId: graphId(calendarId), ...args }),
  }
}
