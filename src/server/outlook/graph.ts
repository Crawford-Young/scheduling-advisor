import { z } from 'zod'
import { FIRST_SYNC_PAST_DAYS } from '@/lib/google-import'
import { OutlookError, microsoftReasonOf } from '@/lib/outlook-error'
import {
  OUTLOOK_CALENDAR_SELECT,
  OUTLOOK_EVENT_SELECT,
  importedCalendar,
  importedOccurrence,
  importedOneOff,
  importedSeries,
  importedSeriesSince,
  outlookCalendarSchema,
  outlookEventSchema,
  outlookOccurrenceRef,
  type OutlookEvent,
  type OutlookSeriesChanges,
} from '@/lib/outlook-events'
import { outlookUidForms } from '@/lib/outlook-uid'
import {
  MAX_LIST_PAGES,
  type GoogleCalendarListEntry,
  type GoogleEvent,
} from '@/server/services/impl/google-calendar-read'
import { graphRoot } from './config'
import { callMicrosoft, type MicrosoftAnswer } from './http'

// Outlook import (cybond-specs#62): the read side, one function for each of
// `google-calendar-read.ts`, answering in the same shapes. A PLAIN server-only
// module: every function takes a live access token, which travels only in the
// Authorization header and only to Graph. A page or a batched read that fails
// throws: it must never look like a deletion. A list read while the calendar
// changes can still miss an item, so its absence alone proves nothing: confirm
// it with `getOutlookEvent` before anything is retired.
// Model: docs/agents/outlook-import.md.

const EVENTS_PAGE_SIZE = 500
/** Graph's own limit on one `$batch`. */
const BATCH_SIZE = 20
const MS_PER_DAY = 86_400_000
const HTTP_NOT_FOUND = 404
const HTTP_OK_MIN = 200
const HTTP_OK_MAX = 299
/** Ids that survive a move between calendars, and every time in UTC. */
const PREFER = 'IdType="ImmutableId", outlook.timezone="UTC"'

const EXCEPTIONS_NEXT_LINK = 'exceptionOccurrences@odata.nextLink'

const pageSchema = z.object({
  value: z.array(z.unknown()),
  '@odata.nextLink': z.string().optional(),
})
const errorSchema = z.object({ error: z.object({ code: z.string() }) })
const changesSchema = z.object({
  cancelledOccurrences: z.array(z.string()).nullish(),
  exceptionOccurrences: z.array(outlookEventSchema),
  [EXCEPTIONS_NEXT_LINK]: z.string().optional(),
})
const batchSchema = z.object({
  responses: z.array(z.object({ id: z.string(), status: z.number(), body: z.unknown() })),
})

/** An OData string literal. */
function quoted(value: string): string {
  return `'${value.replaceAll("'", "''")}'`
}

function pathOf(path: string, query: Readonly<Record<string, string>>): string {
  // OData reads `+` as a plus sign, so a space must be %20.
  const search = Object.entries(query).map(([key, value]) => `${key}=${encodeURIComponent(value)}`)
  return `${path}?${search.join('&')}`
}

function eventsPath(calendarId: string, rest = ''): string {
  return `me/calendars/${encodeURIComponent(calendarId)}/events${rest}`
}

function eventPath(calendarId: string, eventId: string, rest = ''): string {
  return eventsPath(calendarId, `/${encodeURIComponent(eventId)}${rest}`)
}

function graphFault({ status, body }: Pick<MicrosoftAnswer, 'status' | 'body'>): OutlookError {
  const error = errorSchema.safeParse(body)
  const reason = error.success ? microsoftReasonOf(error.data.error.code) : 'other'
  return new OutlookError('graph', reason, status)
}

async function call(accessToken: string, url: string, batch?: string): Promise<MicrosoftAnswer> {
  return callMicrosoft('graph', url, {
    method: batch === undefined ? 'GET' : 'POST',
    headers: {
      authorization: `Bearer ${accessToken}`,
      prefer: PREFER,
      ...(batch !== undefined && { 'content-type': 'application/json' }),
    },
    body: batch,
  })
}

/** Reads `body` as `schema`. Zod's own message would quote the event, so it is dropped. */
function read<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body)
  if (!parsed.success) throw new OutlookError('graph', 'malformed')
  return parsed.data
}

/** Runs a mapping. Whatever it throws comes from the answer, and may quote it: drop it. */
function mapped<T>(map: () => T): T {
  try {
    return map()
  } catch {
    throw new OutlookError('graph', 'malformed')
  }
}

/** Whether a next link stays on Graph: anywhere else, following it would hand over the token. */
function isGraphUrl(link: string): boolean {
  const root = new URL(graphRoot())
  const url = URL.parse(link)
  return url !== null && url.origin === root.origin && url.pathname.startsWith(root.pathname)
}

/** Each id once, as last read: an item can move onto a later page, or change, between two reads. */
function latest<T extends { readonly id: string }>(items: readonly T[]): T[] {
  return [...new Map(items.map((item) => [item.id, item])).values()]
}

/** Every item from `firstUrl` on, following next links; more than the page limit is a fault. */
async function allPages<T extends { readonly id: string }>(
  accessToken: string,
  firstUrl: string,
  itemSchema: z.ZodType<T>,
): Promise<T[]> {
  const items: T[] = []
  let url = firstUrl
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    if (!isGraphUrl(url)) throw new OutlookError('graph', 'foreign-link')
    const answer = await call(accessToken, url)
    if (!answer.ok) throw graphFault(answer)
    const { value, '@odata.nextLink': next } = read(pageSchema, answer.body)
    items.push(...value.map((item) => read(itemSchema, item)))
    if (!next) return latest(items)
    url = next
  }
  throw new OutlookError('graph', 'too-many-pages')
}

async function listEvents(
  accessToken: string,
  calendarId: string,
  filter: string,
): Promise<OutlookEvent[]> {
  const path = pathOf(eventsPath(calendarId), {
    $select: OUTLOOK_EVENT_SELECT,
    $filter: filter,
    $top: String(EVENTS_PAGE_SIZE),
  })
  return allPages(accessToken, `${graphRoot()}${path}`, outlookEventSchema)
}

function changesPath(calendarId: string, masterId: string): string {
  return pathOf(eventPath(calendarId, masterId), {
    $select: 'id,cancelledOccurrences',
    $expand: `exceptionOccurrences($select=${OUTLOOK_EVENT_SELECT})`,
  })
}

async function changesOf(accessToken: string, body: unknown): Promise<OutlookSeriesChanges> {
  const changes = read(changesSchema, body)
  const next = changes[EXCEPTIONS_NEXT_LINK]
  const more = next ? await allPages(accessToken, next, outlookEventSchema) : []
  return {
    exceptions: latest([...changes.exceptionOccurrences, ...more]),
    cancelled: changes.cancelledOccurrences ?? null,
  }
}

/** Up to `BATCH_SIZE` masters' changes in one request, in the order asked. */
async function batchChanges(
  accessToken: string,
  calendarId: string,
  masters: readonly OutlookEvent[],
): Promise<OutlookSeriesChanges[]> {
  const requests = masters.map((master, index) => ({
    id: String(index),
    method: 'GET',
    url: `/${changesPath(calendarId, master.id)}`,
    headers: { prefer: PREFER },
  }))
  const answer = await call(accessToken, `${graphRoot()}$batch`, JSON.stringify({ requests }))
  if (!answer.ok) throw graphFault(answer)
  const { responses } = read(batchSchema, answer.body)
  const byId = new Map(responses.map((response) => [response.id, response]))
  const out: OutlookSeriesChanges[] = []
  for (const { id } of requests) {
    const response = byId.get(id)
    if (!response) throw new OutlookError('graph', 'malformed')
    if (response.status < HTTP_OK_MIN || response.status > HTTP_OK_MAX) throw graphFault(response)
    out.push(await changesOf(accessToken, response.body))
  }
  return out
}

/** Each master, followed by its moved and deleted occurrences: all, or those `from` on. */
async function readSeries(
  accessToken: string,
  calendarId: string,
  masters: readonly OutlookEvent[],
  from?: Date,
): Promise<GoogleEvent[]> {
  const out: GoogleEvent[] = []
  for (let first = 0; first < masters.length; first += BATCH_SIZE) {
    const batch = masters.slice(first, first + BATCH_SIZE)
    const changes = await batchChanges(accessToken, calendarId, batch)
    batch.forEach((master, index) => {
      const change = changes[index]!
      out.push(
        ...mapped(() =>
          from ? importedSeriesSince(master, change, from) : importedSeries(master, change),
        ),
      )
    })
  }
  return out
}

/** The calendars in the person's own mailbox, shared ones they added included. */
export async function listOutlookCalendars(
  accessToken: string,
): Promise<GoogleCalendarListEntry[]> {
  const path = pathOf('me/calendars', { $select: OUTLOOK_CALENDAR_SELECT })
  const calendars = await allPages(accessToken, `${graphRoot()}${path}`, outlookCalendarSchema)
  return calendars.map(importedCalendar)
}

export interface ListOutlookEventsArgs {
  readonly calendarId: string
  readonly now: Date
}

/** The one-offs, then each series with its changes; a series' own occurrences are read with it. */
async function itemsOf(
  accessToken: string,
  calendarId: string,
  events: readonly OutlookEvent[],
  from?: Date,
): Promise<GoogleEvent[]> {
  const oneOffs = events.filter((event) => event.type === 'singleInstance')
  const masters = events.filter((event) => event.type === 'seriesMaster')
  return [
    ...mapped(() => oneOffs.map(importedOneOff)),
    ...(await readSeries(accessToken, calendarId, masters, from)),
  ]
}

/**
 * One calendar from the first-sync window on: the one-offs and series not over
 * before it opens. Graph has no delta over a calendar's masters, so each run
 * reads it all, in two reads, as neither filter covers both kinds. The series
 * come first and the later read wins, so an event that becomes a series, or
 * stops being one, in between is listed once, as what it is now.
 */
export async function listOutlookEvents(
  accessToken: string,
  { calendarId, now }: ListOutlookEventsArgs,
): Promise<GoogleEvent[]> {
  const from = new Date(now.getTime() - FIRST_SYNC_PAST_DAYS * MS_PER_DAY)
  const series = await listEvents(accessToken, calendarId, "type eq 'seriesMaster'")
  const recent = await listEvents(
    accessToken,
    calendarId,
    `end/dateTime ge ${quoted(from.toISOString())}`,
  )
  return itemsOf(accessToken, calendarId, latest([...series, ...recent]), from)
}

export interface ListOutlookEventsByUidArgs {
  readonly calendarId: string
  /** The meeting's UID as the import stores it: never logged. */
  readonly iCalUID: string
}

/** One meeting's items in one calendar, under either spelling of its UID. */
export async function listOutlookEventsByUid(
  accessToken: string,
  { calendarId, iCalUID }: ListOutlookEventsByUidArgs,
): Promise<GoogleEvent[]> {
  const filter = outlookUidForms(iCalUID)
    .map((uid) => `iCalUId eq ${quoted(uid)}`)
    .join(' or ')
  return itemsOf(accessToken, calendarId, await listEvents(accessToken, calendarId, filter))
}

export interface GetOutlookEventArgs {
  readonly calendarId: string
  /** An event's Graph id, or an occurrence's id as the import writes it: never logged. */
  readonly eventId: string
}

async function getOne(
  accessToken: string,
  calendarId: string,
  eventId: string,
): Promise<OutlookEvent | null> {
  const path = pathOf(eventPath(calendarId, eventId), { $select: OUTLOOK_EVENT_SELECT })
  const answer = await call(accessToken, `${graphRoot()}${path}`)
  if (answer.status === HTTP_NOT_FOUND) return null
  if (!answer.ok) throw graphFault(answer)
  return read(outlookEventSchema, answer.body)
}

/** One item by the id the import holds, or null when the calendar has no such item. */
export async function getOutlookEvent(
  accessToken: string,
  { calendarId, eventId }: GetOutlookEventArgs,
): Promise<GoogleEvent | null> {
  const occurrence = outlookOccurrenceRef(eventId)
  const event = await getOne(accessToken, calendarId, occurrence?.masterId ?? eventId)
  if (event === null) return null
  if (event.type !== 'seriesMaster') {
    return occurrence ? null : mapped(() => importedOneOff(event))
  }
  const items = await readSeries(accessToken, calendarId, [event])
  const held = items.find((item) => item.id === eventId)
  if (held || !occurrence) return held ?? null
  // An occurrence nobody moved or deleted is only in the expanded series.
  const instances = await expand(accessToken, event, {
    calendarId,
    timeMin: occurrence.originalAt,
    timeMax: new Date(occurrence.originalAt.getTime() + MS_PER_DAY),
  })
  return instances.find((item) => item.id === eventId) ?? null
}

export interface ListOutlookInstancesArgs {
  readonly calendarId: string
  /** The series master's id. */
  readonly eventId: string
  readonly timeMin: Date
  readonly timeMax: Date
}

async function expand(
  accessToken: string,
  master: OutlookEvent,
  { calendarId, timeMin, timeMax }: Omit<ListOutlookInstancesArgs, 'eventId'>,
): Promise<GoogleEvent[]> {
  const path = pathOf(eventPath(calendarId, master.id, '/instances'), {
    startDateTime: timeMin.toISOString(),
    endDateTime: timeMax.toISOString(),
    $select: OUTLOOK_EVENT_SELECT,
    $top: String(EVENTS_PAGE_SIZE),
  })
  const instances = await allPages(accessToken, `${graphRoot()}${path}`, outlookEventSchema)
  return mapped(() => instances.map((event) => importedOccurrence(event, master)))
}

/**
 * One series' instances in `[timeMin, timeMax)`, for a rule Cybond cannot
 * repeat. Reads the master first: whether the series is all-day decides how
 * each instance's original start is written.
 */
export async function listOutlookInstances(
  accessToken: string,
  { eventId, ...window }: ListOutlookInstancesArgs,
): Promise<GoogleEvent[]> {
  const master = await getOne(accessToken, window.calendarId, eventId)
  if (master === null) throw new OutlookError('graph', 'ErrorItemNotFound', HTTP_NOT_FOUND)
  return expand(accessToken, master, window)
}
