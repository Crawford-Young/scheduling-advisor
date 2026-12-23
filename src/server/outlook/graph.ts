import { z } from 'zod'
import { FIRST_SYNC_PAST_DAYS } from '@/lib/google-import'
import { OutlookError, microsoftReasonOf } from '@/lib/outlook-error'
import {
  OUTLOOK_CALENDAR_SELECT,
  OUTLOOK_EVENT_SELECT,
  importedCalendar,
  importedOccurrence,
  importedOneOff,
  importedOneOffSince,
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
// changes can still miss an item, so its absence alone proves nothing: the doc
// says how to confirm it before anything is retired.
// Model: docs/agents/outlook-import.md.

const EVENTS_PAGE_SIZE = 500
/** Graph's own limit on one `$batch`. */
const BATCH_SIZE = 20
const MS_PER_DAY = 86_400_000
const HTTP_NOT_FOUND = 404
const HTTP_SERVER_ERROR = 500
/** A refused sign-in or a throttled read, which says nothing about the one item asked for. */
const RUN_FAULTS: ReadonlySet<number> = new Set([401, 403, 429])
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

/** Where an import's window opens: the same instant for the list and for what it left out. */
function windowStart(now: Date): Date {
  return new Date(now.getTime() - FIRST_SYNC_PAST_DAYS * MS_PER_DAY)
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

type BatchAnswer = z.infer<typeof batchSchema>['responses'][number]

const isOk = ({ status }: BatchAnswer): boolean => status >= HTTP_OK_MIN && status <= HTTP_OK_MAX

/** Up to `BATCH_SIZE` reads in one request, each answer in the order asked. */
async function batchReads(accessToken: string, paths: readonly string[]): Promise<BatchAnswer[]> {
  const requests = paths.map((path, index) => ({
    id: String(index),
    method: 'GET',
    url: `/${path}`,
    headers: { prefer: PREFER },
  }))
  const answer = await call(accessToken, `${graphRoot()}$batch`, JSON.stringify({ requests }))
  if (!answer.ok) throw graphFault(answer)
  const { responses } = read(batchSchema, answer.body)
  const byId = new Map(responses.map((response) => [response.id, response]))
  return requests.map(({ id }) => {
    const response = byId.get(id)
    if (!response) throw new OutlookError('graph', 'malformed')
    return response
  })
}

/** Up to `BATCH_SIZE` masters' changes in one request, in the order asked. */
async function batchChanges(
  accessToken: string,
  calendarId: string,
  masters: readonly OutlookEvent[],
): Promise<OutlookSeriesChanges[]> {
  const out: OutlookSeriesChanges[] = []
  const paths = masters.map((master) => changesPath(calendarId, master.id))
  for (const response of await batchReads(accessToken, paths)) {
    if (!isOk(response)) throw graphFault(response)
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

function ofType(events: readonly OutlookEvent[], type: OutlookEvent['type']): OutlookEvent[] {
  return events.filter((event) => event.type === type)
}

/** The one-offs, then each series with its changes; a series' own occurrences are read with it. */
async function itemsOf(
  accessToken: string,
  calendarId: string,
  events: readonly OutlookEvent[],
  from?: Date,
): Promise<GoogleEvent[]> {
  const oneOffs = ofType(events, 'singleInstance')
  return [
    ...mapped(() => oneOffs.map(importedOneOff)),
    ...(await readSeries(accessToken, calendarId, ofType(events, 'seriesMaster'), from)),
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
  const from = windowStart(now)
  const series = await listEvents(accessToken, calendarId, "type eq 'seriesMaster'")
  const recent = await listEvents(
    accessToken,
    calendarId,
    `end/dateTime ge ${quoted(from.toISOString())}`,
  )
  return itemsOf(accessToken, calendarId, latest([...series, ...recent]), from)
}

/** The two kinds a link holds by its own id; an occurrence belongs to its series. */
const WHOLE_TYPES: ReadonlySet<string> = new Set(['singleInstance', 'seriesMaster'])

/** A stored link's item, as last read. */
export interface HeldOutlookItem {
  readonly id: string
  readonly etag: string
}

export interface ConfirmOutlookEventsArgs {
  readonly calendarId: string
  readonly now: Date
  /** The one-offs and masters the list left out: ids never logged. */
  readonly held: readonly HeldOutlookItem[]
}

/**
 * What became of the items a list left out, asked one by one, as a list read
 * while the calendar changes can miss an item. One that is gone, or was changed
 * to end before the window, is answered as cancelled; one still there as it is
 * now, with its series. One that only aged out of the window, or that Graph will
 * not answer for, is left out: nothing is known to have been deleted. A refused
 * sign-in, a throttled read or a server fault throws, so the run writes nothing.
 */
export async function confirmOutlookEvents(
  accessToken: string,
  { calendarId, now, held }: ConfirmOutlookEventsArgs,
): Promise<GoogleEvent[]> {
  const from = windowStart(now)
  const out: GoogleEvent[] = []
  for (let first = 0; first < held.length; first += BATCH_SIZE) {
    const batch = held.slice(first, first + BATCH_SIZE)
    const answers = await batchReads(
      accessToken,
      batch.map(({ id }) => onePath(calendarId, id)),
    )
    const found: OutlookEvent[] = []
    batch.forEach(({ id }, index) => {
      const answer = answers[index]!
      const { status } = answer
      if (isOk(answer)) found.push(read(outlookEventSchema, answer.body))
      else if (status === HTTP_NOT_FOUND) out.push({ id, status: 'cancelled' })
      else if (status >= HTTP_SERVER_ERROR || RUN_FAULTS.has(status)) throw graphFault(answer)
    })
    const items = [
      ...mapped(() => ofType(found, 'singleInstance').flatMap((e) => importedOneOffSince(e, from))),
      ...(await readSeries(accessToken, calendarId, ofType(found, 'seriesMaster'), from)),
    ]
    out.push(...items)
    const current = new Set(items.map((item) => item.id))
    const etags = new Map(batch.map((link) => [link.id, link.etag]))
    for (const event of found) {
      const { etag } = mapped(() => importedOneOff(event))
      const over = WHOLE_TYPES.has(event.type) && !current.has(event.id)
      if (over && etag !== etags.get(event.id))
        out.push({ id: event.id, etag, status: 'cancelled' })
    }
  }
  return out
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

function onePath(calendarId: string, eventId: string): string {
  return pathOf(eventPath(calendarId, eventId), { $select: OUTLOOK_EVENT_SELECT })
}

async function getOne(
  accessToken: string,
  calendarId: string,
  eventId: string,
): Promise<OutlookEvent | null> {
  const answer = await call(accessToken, `${graphRoot()}${onePath(calendarId, eventId)}`)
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
