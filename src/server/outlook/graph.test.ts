// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/env', () => ({ env: { NEXT_PUBLIC_APP_URL: 'https://app.example.test' } }))

import { MAX_LIST_PAGES } from '@/server/services/impl/google-calendar-read'
import {
  confirmOutlookEvents,
  getOutlookEvent,
  listOutlookCalendars,
  listOutlookEvents,
  listOutlookEventsByUid,
  listOutlookInstances,
} from './graph'

const TOKEN = 'live-access-token'
const ROOT = 'https://graph.microsoft.com/v1.0/'
const NOW = new Date('2027-03-10T12:00:00.000Z')
const CAL = 'cal/1='

const ONE_OFF = {
  id: 'one=',
  '@odata.etag': 'W/"1"',
  type: 'singleInstance',
  iCalUId: "it's",
  isAllDay: false,
  subject: 'Planning',
  start: { dateTime: '2027-03-11T09:00:00.0000000', timeZone: 'UTC' },
  end: { dateTime: '2027-03-11T10:00:00.0000000', timeZone: 'UTC' },
}
const MASTER = {
  ...ONE_OFF,
  id: 'series=',
  type: 'seriesMaster',
  recurrence: {
    pattern: { type: 'daily', interval: 1 },
    range: { type: 'noEnd', startDate: '2027-03-11', recurrenceTimeZone: 'UTC' },
  },
}
const occurrenceOn = (day: string, type = 'occurrence') => ({
  ...ONE_OFF,
  id: `occ-${day}`,
  type,
  originalStart: `${day}T09:00:00Z`,
})

interface Call {
  readonly url: URL
  readonly init: RequestInit
}
interface Reply {
  readonly status?: number
  readonly body: unknown
}
const calls: Call[] = []
let reply: (call: Call) => Reply

/** Answers a batch by asking `one` for each inner request. */
function batchOf(call: Call, one: (url: string, index: number) => Reply): Reply {
  const { requests } = JSON.parse(call.init.body as string) as {
    requests: { id: string; url: string }[]
  }
  const responses = requests.map(({ id, url }, index) => ({ id, status: 200, ...one(url, index) }))
  return { body: { responses } }
}
const UNCHANGED: Reply = { body: { cancelledOccurrences: [], exceptionOccurrences: [] } }
const isBatch = ({ url }: Call): boolean => url.pathname.endsWith('/$batch')

/** A calendar holding `events`, whose series answer their changes with `changes`. */
function calendarWith(events: readonly unknown[], changes: Reply = UNCHANGED): void {
  reply = (call) => (isBatch(call) ? batchOf(call, () => changes) : { body: { value: events } })
}

beforeEach(() => {
  vi.stubEnv('E2E_MICROSOFT_API_ROOT', '')
  vi.stubGlobal('fetch', (async (input: string, init: RequestInit) => {
    const call = { url: new URL(input), init }
    calls.push(call)
    const { status = 200, body } = reply(call)
    return new Response(JSON.stringify(body), { status })
  }) as typeof fetch)
})
afterEach(() => {
  calls.length = 0
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const list = () => listOutlookEvents(TOKEN, { calendarId: CAL, now: NOW })

describe('every call', () => {
  it('carries the token in its header only, and asks for UTC and lasting ids', async () => {
    calendarWith([ONE_OFF, MASTER])
    await list()
    expect(calls).toHaveLength(3)
    for (const { url, init } of calls) {
      expect(url.href).not.toContain(TOKEN)
      expect(init).toMatchObject({ redirect: 'error', cache: 'no-store' })
      expect(init.headers).toMatchObject({
        authorization: `Bearer ${TOKEN}`,
        prefer: 'IdType="ImmutableId", outlook.timezone="UTC"',
      })
    }
    const { requests } = JSON.parse(calls[2]!.init.body as string)
    expect(requests[0].headers).toEqual({
      prefer: 'IdType="ImmutableId", outlook.timezone="UTC"',
    })
  })
})

describe('listOutlookCalendars', () => {
  it('follows next links to the end', async () => {
    reply = ({ url }) =>
      url.searchParams.has('$skip')
        ? { body: { value: [{ id: 'b=', name: 'B' }] } }
        : {
            body: {
              value: [{ id: 'a=', name: 'A', isDefaultCalendar: true }],
              '@odata.nextLink': `${ROOT}me/calendars?$skip=1`,
            },
          }
    const calendars = await listOutlookCalendars(TOKEN)
    expect(calendars.map(({ id, primary }) => [id, primary])).toEqual([
      ['a=', true],
      ['b=', false],
    ])
  })

  it.each([
    'https://evil.example.test/v1.0/me/calendars',
    'http://graph.microsoft.com/v1.0/me/calendars',
    'https://graph.microsoft.com/beta/me/calendars',
    'not a url',
  ])('never sends the token to %s', async (link) => {
    reply = () => ({ body: { value: [], '@odata.nextLink': link } })
    await expect(listOutlookCalendars(TOKEN)).rejects.toMatchObject({ reason: 'foreign-link' })
    expect(calls).toHaveLength(1)
  })

  it('stops a list that never ends', async () => {
    reply = () => ({ body: { value: [], '@odata.nextLink': `${ROOT}me/calendars?$skip=1` } })
    await expect(listOutlookCalendars(TOKEN)).rejects.toMatchObject({ reason: 'too-many-pages' })
    expect(calls).toHaveLength(MAX_LIST_PAGES)
  })

  it.each([
    [401, { error: { code: 'InvalidAuthenticationToken' } }, 'InvalidAuthenticationToken'],
    [500, 'oops', 'other'],
  ])('throws Graph’s %i as a loggable reason', async (status, body, reason) => {
    reply = () => ({ status, body })
    await expect(listOutlookCalendars(TOKEN)).rejects.toMatchObject({
      stage: 'graph',
      reason,
      httpStatus: status,
    })
  })

  it('throws on an answer it cannot read, without quoting it', async () => {
    reply = () => ({ body: { value: [{ id: 7, name: 'Private name' }] } })
    const error = await listOutlookCalendars(TOKEN).catch((e: unknown) => e)
    expect(error).toMatchObject({ reason: 'malformed' })
    expect(String(error) + JSON.stringify(error)).not.toContain('Private name')
  })
})

describe('listOutlookEvents', () => {
  it('reads recent one-offs and every series, each kept to its own type', async () => {
    calendarWith([ONE_OFF, MASTER], {
      body: {
        cancelledOccurrences: ['OID.series=.2027-03-13'],
        exceptionOccurrences: [occurrenceOn('2027-03-12', 'exception')],
      },
    })
    const items = await list()
    expect(items.map(({ id, status }) => [id, status])).toEqual([
      ['one=', 'confirmed'],
      ['series=', 'confirmed'],
      ['series=_20270312T090000Z', 'confirmed'],
      ['series=_20270313T090000Z', 'cancelled'],
    ])
    expect(calls[0]!.url.pathname).toBe('/v1.0/me/calendars/cal%2F1%3D/events')
    expect(calls.slice(0, 2).map(({ url }) => url.searchParams.get('$filter'))).toEqual([
      "type eq 'seriesMaster'",
      "end/dateTime ge '2027-02-08T12:00:00.000Z'",
    ])
    expect(calls[1]!.url.search).not.toContain('+')
  })

  /** Answers the series read and the read by end differently, as a calendar edited between them does. */
  function editedBetweenReads(series: readonly unknown[], recent: readonly unknown[]): void {
    reply = (call) => {
      if (isBatch(call)) return batchOf(call, () => UNCHANGED)
      const bySeries = call.url.searchParams.get('$filter')!.startsWith('type eq')
      return { body: { value: bySeries ? series : recent } }
    }
  }

  it('lists an event once, as it is now, when it changes kind between the reads', async () => {
    const single = { ...ONE_OFF, id: 'series=' }
    editedBetweenReads([], [MASTER])
    const started = await list()
    expect(started.map(({ id, recurrence }) => [id, recurrence?.length])).toEqual([['series=', 1]])
    editedBetweenReads([MASTER], [single])
    const stopped = await list()
    expect(stopped.map(({ id, recurrence }) => [id, recurrence])).toEqual([['series=', undefined]])
  })

  it('keeps an old series that only the series read holds', async () => {
    editedBetweenReads([MASTER], [ONE_OFF])
    expect((await list()).map(({ id }) => id)).toEqual(['one=', 'series='])
  })

  it('leaves a series’ own occurrences to the series', async () => {
    editedBetweenReads([], [occurrenceOn('2027-03-12'), occurrenceOn('2027-03-13', 'exception')])
    await expect(list()).resolves.toEqual([])
  })

  it('lists an event once when paging repeats it, as last read', async () => {
    reply = ({ url }) =>
      url.searchParams.has('$skip')
        ? { body: { value: [{ ...ONE_OFF, subject: 'Renamed' }] } }
        : { body: { value: [ONE_OFF], '@odata.nextLink': `${ROOT}me/events?$skip=1` } }
    expect((await list()).map(({ id, summary }) => [id, summary])).toEqual([['one=', 'Renamed']])
  })

  it('leaves out what was over before the window opened', async () => {
    const range = { type: 'endDate', endDate: '2027-01-15', startDate: '2027-01-01' }
    const over = {
      ...MASTER,
      id: 'over=',
      start: { dateTime: '2027-01-01T09:00:00', timeZone: 'UTC' },
      end: { dateTime: '2027-01-01T10:00:00', timeZone: 'UTC' },
      recurrence: { ...MASTER.recurrence, range: { ...MASTER.recurrence.range, ...range } },
    }
    calendarWith([over, MASTER])
    expect((await list()).map(({ id }) => id)).toEqual(['series='])
    // A lookup by id or by meeting answers for any age.
    await expect(
      listOutlookEventsByUid(TOKEN, { calendarId: CAL, iCalUID: "it's" }),
    ).resolves.toHaveLength(2)
  })

  it('makes no batch when there is no series', async () => {
    calendarWith([ONE_OFF])
    await expect(list()).resolves.toHaveLength(1)
    expect(calls.some(isBatch)).toBe(false)
  })

  it('batches series by twenty and pairs answers by id, not order', async () => {
    const masters = Array.from({ length: 21 }, (_, n) => ({ ...MASTER, id: `m${n}=` }))
    reply = (call) => {
      if (!isBatch(call)) return { body: { value: masters } }
      const { body } = batchOf(call, (url) => {
        const id = decodeURIComponent(/events\/([^?]+)/.exec(url)![1]!)
        const day = `2027-03-${10 + Number(/\d+/.exec(id)![0])}`
        return {
          body: {
            cancelledOccurrences: [],
            exceptionOccurrences: [occurrenceOn(day, 'exception')],
          },
        }
      })
      return { body: { responses: (body as { responses: unknown[] }).responses.reverse() } }
    }
    const items = await list()
    expect(calls.filter(isBatch)).toHaveLength(2)
    expect(items.map(({ id }) => id)).toEqual(
      masters.flatMap(({ id }, n) => [id, `${id}_202703${10 + n}T090000Z`]),
    )
  })

  it("reads the rest of a series' moved occurrences", async () => {
    const next = `${ROOT}me/events/series=/exceptionOccurrences?$skip=1`
    reply = (call) => {
      if (isBatch(call)) {
        return batchOf(call, () => ({
          body: {
            cancelledOccurrences: [],
            exceptionOccurrences: [occurrenceOn('2027-03-12', 'exception')],
            'exceptionOccurrences@odata.nextLink': next,
          },
        }))
      }
      return call.url.href === new URL(next).href
        ? { body: { value: [occurrenceOn('2027-03-14', 'exception')] } }
        : { body: { value: [MASTER] } }
    }
    expect((await list()).map(({ id }) => id)).toEqual([
      'series=',
      'series=_20270312T090000Z',
      'series=_20270314T090000Z',
    ])
  })

  it('lists a moved occurrence once when paging repeats it, as last read', async () => {
    const moved = occurrenceOn('2027-03-12', 'exception')
    reply = (call) => {
      if (isBatch(call)) {
        return batchOf(call, () => ({
          body: {
            cancelledOccurrences: [],
            exceptionOccurrences: [moved],
            'exceptionOccurrences@odata.nextLink': `${ROOT}me/events/series=/exceptionOccurrences?$skip=1`,
          },
        }))
      }
      const again = call.url.searchParams.has('$skip')
      return { body: { value: again ? [{ ...moved, subject: 'Renamed' }] : [MASTER] } }
    }
    expect((await list()).map(({ id, summary }) => [id, summary])).toEqual([
      ['series=', 'Planning'],
      ['series=_20270312T090000Z', 'Renamed'],
    ])
  })

  it.each<[string, (call: Call) => Reply, object]>([
    [
      'one item',
      (call) =>
        batchOf(call, () => ({ status: 429, body: { error: { code: 'TooManyRequests' } } })),
      { reason: 'TooManyRequests', httpStatus: 429 },
    ],
    [
      'the whole batch',
      () => ({ status: 503, body: { error: { code: 'ServiceNotAvailable' } } }),
      { reason: 'ServiceNotAvailable', httpStatus: 503 },
    ],
    ['an unanswered item', () => ({ body: { responses: [] } }), { reason: 'malformed' }],
  ])('throws, never dropping a series, when %s fails', async (_, batch, fault) => {
    reply = (call) => (isBatch(call) ? batch(call) : { body: { value: [ONE_OFF, MASTER] } })
    await expect(list()).rejects.toMatchObject(fault)
  })

  it('falls back when Graph leaves out the deleted occurrences', async () => {
    calendarWith([MASTER], { body: { exceptionOccurrences: [] } })
    expect((await list())[0]!.recurrence).toEqual(['RRULE:FREQ=UNREADABLE'])
  })

  it('throws on a time it cannot read', async () => {
    calendarWith([{ ...ONE_OFF, start: { dateTime: 'soon', timeZone: 'UTC' } }])
    await expect(list()).rejects.toMatchObject({ stage: 'graph', reason: 'malformed' })
  })
})

describe('listOutlookEventsByUid', () => {
  it('asks for both spellings of the id, quotes doubled', async () => {
    calendarWith([ONE_OFF, MASTER, occurrenceOn('2027-03-12')])
    const items = await listOutlookEventsByUid(TOKEN, { calendarId: CAL, iCalUID: "it's" })
    expect(items.map(({ id }) => id)).toEqual(['one=', 'series='])
    expect(calls[0]!.url.searchParams.get('$filter')).toMatch(
      /^iCalUId eq 'it''s' or iCalUId eq '0400[0-9A-F]+'$/,
    )
  })

  it('lists an event once when paging repeats it, as last read', async () => {
    reply = ({ url }) =>
      url.searchParams.has('$skip')
        ? { body: { value: [{ ...ONE_OFF, subject: 'Renamed' }] } }
        : { body: { value: [ONE_OFF], '@odata.nextLink': `${ROOT}me/events?$skip=1` } }
    const items = await listOutlookEventsByUid(TOKEN, { calendarId: CAL, iCalUID: "it's" })
    expect(items.map(({ id, summary }) => [id, summary])).toEqual([['one=', 'Renamed']])
  })
})

describe('getOutlookEvent', () => {
  const get = (eventId: string) => getOutlookEvent(TOKEN, { calendarId: CAL, eventId })

  it('reads a one-off, and null for one that is gone', async () => {
    reply = () => ({ body: ONE_OFF })
    await expect(get('one=')).resolves.toMatchObject({ id: 'one=' })
    // An occurrence id whose event is no longer a series.
    await expect(get('one=_20270312T090000Z')).resolves.toBeNull()
    reply = () => ({ status: 404, body: { error: { code: 'ErrorItemNotFound' } } })
    await expect(get('one=')).resolves.toBeNull()
  })

  it('throws any other failure', async () => {
    reply = () => ({ status: 403, body: { error: { code: 'ErrorAccessDenied' } } })
    await expect(get('one=')).rejects.toMatchObject({ reason: 'ErrorAccessDenied' })
  })

  it('finds a series, a moved, a deleted and an untouched occurrence', async () => {
    reply = (call) => {
      if (isBatch(call)) {
        return batchOf(call, () => ({
          body: {
            cancelledOccurrences: ['OID.series=.2027-03-13'],
            exceptionOccurrences: [occurrenceOn('2027-03-12', 'exception')],
          },
        }))
      }
      return call.url.pathname.endsWith('/instances')
        ? { body: { value: [occurrenceOn('2027-03-14')] } }
        : { body: MASTER }
    }
    await expect(get('series=')).resolves.toMatchObject({ id: 'series=' })
    await expect(get('series=_20270312T090000Z')).resolves.toMatchObject({ status: 'confirmed' })
    await expect(get('series=_20270313T090000Z')).resolves.toMatchObject({ status: 'cancelled' })
    expect(calls.some(({ url }) => url.pathname.endsWith('/instances'))).toBe(false)
    await expect(get('series=_20270314T090000Z')).resolves.toMatchObject({
      recurringEventId: 'series=',
    })
    expect(Object.fromEntries(calls.at(-1)!.url.searchParams)).toMatchObject({
      startDateTime: '2027-03-14T09:00:00.000Z',
      endDateTime: '2027-03-15T09:00:00.000Z',
    })
    await expect(get('series=_20270315T090000Z')).resolves.toBeNull()
  })
})

describe('listOutlookInstances', () => {
  const instances = () =>
    listOutlookInstances(TOKEN, {
      calendarId: CAL,
      eventId: 'series=',
      timeMin: NOW,
      timeMax: new Date('2027-04-10T12:00:00.000Z'),
    })

  it("writes each instance in its series' form", async () => {
    reply = ({ url }) =>
      url.pathname.endsWith('/instances')
        ? { body: { value: [occurrenceOn('2027-03-12')] } }
        : { body: { ...MASTER, isAllDay: true } }
    await expect(instances()).resolves.toEqual([
      expect.objectContaining({ id: 'series=_20270312' }),
    ])
  })

  it('throws when the series is gone, rather than answer that it is empty', async () => {
    reply = () => ({ status: 404, body: { error: { code: 'ErrorItemNotFound' } } })
    await expect(instances()).rejects.toMatchObject({
      reason: 'ErrorItemNotFound',
      httpStatus: 404,
    })
  })
})

describe('confirmOutlookEvents: what a list left out', () => {
  const held = (...ids: string[]) => ids.map((id) => ({ id, etag: 'W/"1"' }))
  const confirm = (items = held('one=')) =>
    confirmOutlookEvents(TOKEN, { calendarId: CAL, now: NOW, held: items })
  /** Each item answered by its id; a series' own changes answered as none. */
  const answering = (answers: Record<string, Reply>): void => {
    reply = (call) =>
      batchOf(call, (url) =>
        url.includes('$expand')
          ? UNCHANGED
          : answers[decodeURIComponent(/events\/([^?]+)\?/.exec(url)![1]!)]!,
      )
  }
  const ENDED = {
    ...ONE_OFF,
    start: { dateTime: '2027-01-11T09:00:00.0000000', timeZone: 'UTC' },
    end: { dateTime: '2027-01-11T10:00:00.0000000', timeZone: 'UTC' },
  }

  it('answers one that is gone as cancelled, and one still there as it is now', async () => {
    answering({
      'gone=': { status: 404, body: { error: { code: 'ErrorItemNotFound' } } },
      'one=': { body: ONE_OFF },
      'series=': { body: MASTER },
    })
    const items = await confirm(held('gone=', 'one=', 'series='))
    expect(items).toHaveLength(3)
    expect(items).toEqual(
      expect.arrayContaining([
        { id: 'gone=', status: 'cancelled' },
        expect.objectContaining({ id: 'one=', status: 'confirmed', summary: 'Planning' }),
        expect.objectContaining({ id: 'series=', recurrence: ['RRULE:FREQ=DAILY;INTERVAL=1'] }),
      ]),
    )
  })

  it('leaves out one that only aged out of the window', async () => {
    answering({ 'one=': { body: ENDED } })
    await expect(confirm()).resolves.toEqual([])
  })

  it('answers one moved to end before the window as cancelled', async () => {
    answering({ 'one=': { body: { ...ENDED, '@odata.etag': 'W/"2"' } } })
    await expect(confirm()).resolves.toEqual([{ id: 'one=', etag: 'W/"2"', status: 'cancelled' }])
  })

  it('leaves out one that is now part of a series, or that Graph refuses to answer for', async () => {
    answering({
      'one=': { body: { ...occurrenceOn('2027-03-12'), id: 'one=', '@odata.etag': 'W/"2"' } },
      'odd=': { status: 400, body: { error: { code: 'ErrorInvalidRequest' } } },
    })
    await expect(confirm(held('one=', 'odd='))).resolves.toEqual([])
  })

  it.each([401, 403, 429, 503])('fails the run on a %i, so nothing is written', async (status) => {
    answering({
      'gone=': { status: 404, body: {} },
      'one=': { status, body: { error: { code: 'Refused' } } },
    })
    await expect(confirm(held('gone=', 'one='))).rejects.toMatchObject({
      stage: 'graph',
      httpStatus: status,
    })
  })

  it('asks twenty at a time', async () => {
    const ids = Array.from({ length: 21 }, (_, index) => `gone${index}`)
    reply = (call) => batchOf(call, () => ({ status: 404, body: {} }))
    await expect(confirm(held(...ids))).resolves.toHaveLength(21)
    expect(calls).toHaveLength(2)
  })
})
