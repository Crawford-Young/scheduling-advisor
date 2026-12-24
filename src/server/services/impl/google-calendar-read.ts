// Google Calendar import (cybond-specs#44): the read side. A plain server-only
// module, never 'use server' and never client-reachable: every function takes
// the caller's `userId`, which must come from a verified identity (the on-read
// sync after a signed-in read, or an auth-gated action). Tokens are read and refreshed through the insert
// service's `callCalendar`, so they stay encrypted at rest; they travel only in
// the Authorization header, never in a URL. Model: docs/agents/google-import.md.
import type { calendar_v3 } from 'googleapis'
import { logger } from '@/lib/logger'
import { hasImportScopes } from '@/lib/google-calendar-scopes'
import { FIRST_SYNC_PAST_DAYS } from '@/lib/google-import'
import { callCalendar } from './google-calendar'
import { isTokenRefreshError } from './google-api-root'

/** Google's largest `events.list` page. */
export const EVENTS_PAGE_SIZE = 2500

/** A list that pages more than this is treated as a fault, not followed forever. */
export const MAX_LIST_PAGES = 100

/**
 * The `fields` masks (#426): Google returns only what the import stores or
 * reads, so guests, the organizer, the creator and meeting links are never
 * fetched. Every name below is read by a mapper: `id`, `etag`, `status`,
 * `iCalUID`, `recurringEventId`, `originalStartTime` and `recurrence` by the
 * sync and plan (`src/server/google-import/{sync,plan}.ts`), `start` and `end`
 * (date, dateTime, timeZone) by `instantOf` and `src/lib/google-rrule.ts`,
 * `summary`, `description` and `location` by `eventFields`, `visibility` by
 * `googlePrivacy` (plan.ts), and
 * `extendedProperties/private` by `hasCybondEventRow` (`src/lib/google-import.ts`).
 * A field a mapper starts reading must be added here, or it arrives empty.
 */
export const EVENT_FIELDS = [
  'id',
  'etag',
  'status',
  'iCalUID',
  'recurringEventId',
  'originalStartTime',
  'recurrence',
  'start',
  'end',
  'summary',
  'description',
  'location',
  'visibility',
  'extendedProperties/private',
].join(',')

/** `events.list` and `events.instances`: the paging tokens and each item's `EVENT_FIELDS`. */
export const EVENTS_LIST_FIELDS = `nextPageToken,nextSyncToken,items(${EVENT_FIELDS})`

/** `calendarList.list`: what `calendarRow` (manage.ts) and the colour lookup (sync.ts) read. */
export const CALENDAR_LIST_FIELDS =
  'nextPageToken,items(id,summary,summaryOverride,timeZone,accessRole,primary,backgroundColor)'

const HTTP_NOT_FOUND = 404
const HTTP_GONE = 410
const MS_PER_DAY = 86_400_000

export type GoogleCalendarListEntry = calendar_v3.Schema$CalendarListEntry
export type GoogleEvent = calendar_v3.Schema$Event

export interface ListGoogleEventsArgs {
  readonly calendarId: string
  /** The stored `nextSyncToken`; null runs the first (full) list. */
  readonly syncToken: string | null
  readonly now: Date
}

/** Every changed item since the token (or every item, on a full list), plus the next token. */
export interface GoogleEventsList {
  readonly kind: 'events'
  readonly events: readonly GoogleEvent[]
  readonly nextSyncToken: string
}

/** Google answered 410 Gone: the caller clears the token and runs a full list. */
export interface SyncTokenExpired {
  readonly kind: 'syncTokenExpired'
}

export type ListGoogleEventsResult = GoogleEventsList | SyncTokenExpired

interface Page<T> {
  readonly items: readonly T[]
  readonly nextPageToken?: string | null
  readonly nextSyncToken?: string | null
}

interface AllPages<T> {
  readonly items: T[]
  readonly nextSyncToken?: string | null
}

/** Follows `nextPageToken` until the last page, which is returned with every item. */
async function allPages<T>(
  fetchPage: (pageToken: string | undefined) => Promise<Page<T>>,
): Promise<AllPages<T>> {
  const items: T[] = []
  let pageToken: string | undefined
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const result = await fetchPage(pageToken)
    items.push(...result.items)
    if (!result.nextPageToken) return { items, nextSyncToken: result.nextSyncToken }
    pageToken = result.nextPageToken
  }
  throw new Error(`Google list ran to more than ${MAX_LIST_PAGES} pages`)
}

function hasStatus(err: unknown, status: number): boolean {
  const e = err as { status?: number; code?: number | string; response?: { status?: number } }
  return e?.response?.status === status || e?.status === status || Number(e?.code) === status
}

function isGone(err: unknown): boolean {
  return hasStatus(err, HTTP_GONE)
}

/** Every calendar on the person's list (owned, shared and subscribed), all pages. */
export async function listGoogleCalendars(userId: string): Promise<GoogleCalendarListEntry[]> {
  return callCalendar(
    userId,
    async (calendar) => {
      const { items } = await allPages(async (pageToken) => {
        const res = await calendar.calendarList.list({
          pageToken,
          fields: CALENDAR_LIST_FIELDS,
        })
        return { items: res.data.items ?? [], nextPageToken: res.data.nextPageToken }
      })
      return items
    },
    hasImportScopes,
  )
}

/**
 * One calendar's events, recurring masters unexpanded (`singleEvents=false`).
 * With no sync token it is the first full list, from `FIRST_SYNC_PAST_DAYS`
 * before `now`; with one, only what changed since (cancellations included).
 * Google refuses a window together with a sync token, so only one is sent.
 */
export async function listGoogleEvents(
  userId: string,
  { calendarId, syncToken, now }: ListGoogleEventsArgs,
): Promise<ListGoogleEventsResult> {
  const window =
    syncToken === null
      ? { timeMin: new Date(now.getTime() - FIRST_SYNC_PAST_DAYS * MS_PER_DAY).toISOString() }
      : { syncToken }
  return callCalendar(
    userId,
    async (calendar) => {
      let listed: Awaited<ReturnType<typeof allPages<GoogleEvent>>>
      try {
        listed = await allPages(async (pageToken) => {
          const res = await calendar.events.list({
            calendarId,
            singleEvents: false,
            maxResults: EVENTS_PAGE_SIZE,
            fields: EVENTS_LIST_FIELDS,
            ...window,
            pageToken,
          })
          return {
            items: res.data.items ?? [],
            nextPageToken: res.data.nextPageToken,
            nextSyncToken: res.data.nextSyncToken,
          }
        })
      } catch (err) {
        // A 410 on a full list has no token to drop: rethrow, so a caller cannot loop.
        // A token refresh failure is not the list's answer: callCalendar maps it.
        if (isTokenRefreshError(err) || !isGone(err) || syncToken === null) throw err
        logger.info({ userId }, 'Google sync token expired; a full sync is needed')
        return { kind: 'syncTokenExpired' } as const
      }
      if (!listed.nextSyncToken) throw new Error('Google events list ended without a nextSyncToken')
      logger.info(
        { userId, events: listed.items.length, full: syncToken === null },
        'Google events listed',
      )
      return { kind: 'events', events: listed.items, nextSyncToken: listed.nextSyncToken } as const
    },
    hasImportScopes,
  )
}

export interface ListGoogleEventsByUidArgs {
  readonly calendarId: string
  /** The meeting's iCalUID: never logged. */
  readonly iCalUID: string
}

/**
 * One meeting's live items in one calendar (`events.list` with Google's
 * `iCalUID` filter), masters unexpanded as the sync's own list has them, every
 * page. No token and no window: Google refuses `iCalUID` with a sync token. The
 * import's adoption (#377) uses it to take a copy its delta never lists again,
 * once the calendar that owned the meeting released it.
 */
export async function listGoogleEventsByUid(
  userId: string,
  { calendarId, iCalUID }: ListGoogleEventsByUidArgs,
): Promise<GoogleEvent[]> {
  return callCalendar(
    userId,
    async (calendar) => {
      const { items } = await allPages(async (pageToken) => {
        const res = await calendar.events.list({
          calendarId,
          iCalUID,
          singleEvents: false,
          maxResults: EVENTS_PAGE_SIZE,
          fields: EVENTS_LIST_FIELDS,
          pageToken,
        })
        return { items: res.data.items ?? [], nextPageToken: res.data.nextPageToken }
      })
      return items
    },
    hasImportScopes,
  )
}

export interface GetGoogleEventArgs {
  readonly calendarId: string
  /** The item's Google id: never logged. */
  readonly eventId: string
}

/**
 * One item of one calendar by its Google id (`events.get`), or null when the
 * calendar holds no such item (404, or 410 for one deleted). The import's
 * adoption (#740) uses it for a released link that has no iCalUID to look up:
 * Google gives an event the same id in every calendar it sits in.
 */
export async function getGoogleEvent(
  userId: string,
  { calendarId, eventId }: GetGoogleEventArgs,
): Promise<GoogleEvent | null> {
  return callCalendar(
    userId,
    async (calendar) => {
      try {
        return (await calendar.events.get({ calendarId, eventId, fields: EVENT_FIELDS })).data
      } catch (err) {
        if (isTokenRefreshError(err)) throw err
        if (hasStatus(err, HTTP_NOT_FOUND) || isGone(err)) return null
        throw err
      }
    },
    hasImportScopes,
  )
}

export interface ListGoogleInstancesArgs {
  readonly calendarId: string
  /** The recurring master's id. */
  readonly eventId: string
  readonly timeMin: Date
  readonly timeMax: Date
}

/**
 * One recurring master's instances in `[timeMin, timeMax)`, as Google expands
 * them (`events.instances`), every page. The import uses it for a master whose
 * rule Cybond cannot repeat yet: each instance becomes one plain event.
 */
export async function listGoogleInstances(
  userId: string,
  { calendarId, eventId, timeMin, timeMax }: ListGoogleInstancesArgs,
): Promise<GoogleEvent[]> {
  return callCalendar(
    userId,
    async (calendar) => {
      const { items } = await allPages(async (pageToken) => {
        const res = await calendar.events.instances({
          calendarId,
          eventId,
          timeMin: timeMin.toISOString(),
          timeMax: timeMax.toISOString(),
          maxResults: EVENTS_PAGE_SIZE,
          fields: EVENTS_LIST_FIELDS,
          pageToken,
        })
        return { items: res.data.items ?? [], nextPageToken: res.data.nextPageToken }
      })
      return items
    },
    hasImportScopes,
  )
}
