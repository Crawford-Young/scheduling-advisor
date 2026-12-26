import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// An Outlook calendar synced against a real Postgres (cybond-specs#62,
// docs/agents/outlook-import.md): the real reader, planner and batch over a
// made-up Graph calendar the tests change between runs. Every run lists in
// full, so what a list no longer says has to be read out of it: an item it
// missed stays, a deleted one goes, and an occurrence whose move or delete was
// undone comes back. No Microsoft call is made: only `fetch` to Graph's own
// host is answered here, and anything it does not know fails the test.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/server/google-import/reader', async (importActual) => {
  const actual = await importActual<typeof import('@/server/google-import/reader')>()
  const { outlookReader } = await import('@/server/outlook/reader')
  return { ...actual, readerFor: () => outlookReader(async () => 'token') }
})

import { and, asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { storedCalendarId } from '@/lib/calendar-provider'
import type { OutlookEvent } from '@/lib/outlook-events'
import { HORIZON_WEEKS } from '@/lib/series-generation'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '62000000-0000-4000-8000-000000000062'
const GRAPH_ORIGIN = 'https://graph.microsoft.com'
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 24 * MS_PER_HOUR
const DAYS_PER_WEEK = 7
const MONDAY = 1
const START_HOUR = 9
/** The upcoming week the tests change: far enough ahead never to have begun. */
const CHANGED_WEEK = 2
const NOT_FOUND = 404
const EVENTS_PATH = /^\/me\/calendars\/[^/]+\/events(?:\/([^/]+)(\/instances)?)?$/

interface Series {
  master: OutlookEvent
  exceptions: OutlookEvent[]
  /** Local dates (UTC here) of deleted occurrences. */
  cancelled: string[]
}

/** The made-up calendar, as Graph holds it now. */
let oneOffs: OutlookEvent[]
let series: Series[]
/** Items the next list misses though the calendar still holds them. */
let missed: Set<string>
/** The ids of the series whose occurrences are whole days. */
const allDay = new Set<string>()
let calendarId: string
let calendars = 0

const graphTime = (at: Date) => ({
  dateTime: at.toISOString().replace('Z', '0000'),
  timeZone: 'UTC',
})
const at = (time: OutlookEvent['start']): number => Date.parse(`${time.dateTime}Z`)
const dayOf = (instant: Date): string => instant.toISOString().slice(0, 'YYYY-MM-DD'.length)

/** The first Monday 09:00 UTC at least a day from now, one instant for the file. */
const MONDAY_SLOT = ((): Date => {
  const midnight = Math.floor(Date.now() / MS_PER_DAY) * MS_PER_DAY
  let slot = midnight + MS_PER_DAY + START_HOUR * MS_PER_HOUR
  while (new Date(slot).getUTCDay() !== MONDAY) slot += MS_PER_DAY
  return new Date(slot)
})()
const slotOf = (week: number): Date =>
  new Date(MONDAY_SLOT.getTime() + week * DAYS_PER_WEEK * MS_PER_DAY)
const SLOT = slotOf(CHANGED_WEEK)
const MOVED = new Date(SLOT.getTime() + 3 * MS_PER_HOUR)

function graphEvent(id: string, start: Date, fields: Partial<OutlookEvent> = {}): OutlookEvent {
  return {
    id,
    '@odata.etag': `W/"${id}-1"`,
    type: 'singleInstance',
    iCalUId: `${id}-uid`,
    isAllDay: false,
    subject: id,
    start: graphTime(start),
    end: graphTime(new Date(start.getTime() + MS_PER_HOUR)),
    ...fields,
  }
}

/** Mondays at 09:00 UTC; with `interval`, a rule Cybond does not repeat. */
function weekly(id: string, interval = 1): Series {
  return {
    master: graphEvent(id, MONDAY_SLOT, {
      type: 'seriesMaster',
      recurrence: {
        pattern: { type: 'weekly', interval, daysOfWeek: ['monday'], firstDayOfWeek: 'sunday' },
        range: { type: 'noEnd', startDate: dayOf(MONDAY_SLOT), recurrenceTimeZone: 'UTC' },
      } as OutlookEvent['recurrence'],
    }),
    exceptions: [],
    cancelled: [],
  }
}

const exceptionOf = ({ master }: Series, slot: Date, start: Date): OutlookEvent =>
  graphEvent(`${master.id}-x`, start, {
    type: 'exception',
    iCalUId: master.iCalUId,
    subject: `${master.id} moved`,
    originalStart: slot.toISOString(),
  })

/** The occurrences of `one` in the asked window, every `interval`th Monday. */
function instancesOf(one: Series, params: URLSearchParams): OutlookEvent[] {
  const [from, to] = ['startDateTime', 'endDateTime'].map((key) => Date.parse(params.get(key)!))
  const { interval } = one.master.recurrence!.pattern as { interval: number }
  const out: OutlookEvent[] = []
  const whole = allDay.has(one.master.id)
  for (let week = 0; slotOf(week).getTime() < to!; week += interval) {
    const slot = new Date(slotOf(week).getTime() - (whole ? START_HOUR * MS_PER_HOUR : 0))
    const iso = slot.toISOString()
    if (one.cancelled.includes(dayOf(slot))) continue
    const moved = one.exceptions.find((item) => item.originalStart === iso)
    out.push(
      moved ??
        graphEvent(`${one.master.id}-w${week}`, slot, {
          type: 'occurrence',
          iCalUId: one.master.iCalUId,
          subject: one.master.subject,
          originalStart: iso,
          ...(whole && { isAllDay: true, end: graphTime(new Date(slot.getTime() + MS_PER_DAY)) }),
        }),
    )
  }
  return out.filter((item) => at(item.start) >= from! && at(item.start) < to!)
}

function graphGet(path: string): { status: number; body: unknown } {
  const { pathname, searchParams } = new URL(path, GRAPH_ORIGIN)
  const match = EVENTS_PATH.exec(pathname)
  if (!match) throw new Error('unknown Graph read')
  if (!match[1]) {
    const masters = series.map(({ master }) => master)
    const filter = searchParams.get('$filter')!
    const from = /^end\/dateTime ge '([^']+)'$/.exec(filter)
    if (!from && filter !== "type eq 'seriesMaster'") throw new Error('unknown Graph filter')
    const value = from
      ? [...oneOffs, ...masters].filter(({ end }) => at(end) >= Date.parse(from[1]!))
      : masters
    return { status: 200, body: { value: value.filter(({ id }) => !missed.has(id)) } }
  }
  const id = decodeURIComponent(match[1])
  const one = series.find(({ master }) => master.id === id)
  const held = one?.master ?? oneOffs.find((item) => item.id === id)
  if (!held) return { status: NOT_FOUND, body: { error: { code: 'ErrorItemNotFound' } } }
  if (match[2]) return { status: 200, body: { value: instancesOf(one!, searchParams) } }
  if (!searchParams.has('$expand')) return { status: 200, body: held }
  return {
    status: 200,
    body: {
      id,
      exceptionOccurrences: one!.exceptions,
      cancelledOccurrences: one!.cancelled.map((day) => `OID.${id}.${day}`),
    },
  }
}

const realFetch = globalThis.fetch

beforeAll(async () => {
  vi.stubEnv('E2E_MICROSOFT_API_ROOT', '')
  vi.stubGlobal('fetch', (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== GRAPH_ORIGIN) return realFetch(input, init)
    const path = url.href.slice(`${GRAPH_ORIGIN}/v1.0`.length)
    if (path !== '/$batch') {
      const { status, body } = graphGet(path)
      return Response.json(body, { status })
    }
    const { requests } = JSON.parse(init!.body as string) as {
      requests: { id: string; url: string }[]
    }
    return Response.json({
      responses: requests.map((request) => ({ id: request.id, ...graphGet(request.url) })),
    })
  }) as typeof fetch)
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-62@example.test', name: 'Owner', username: 'pg_62' })
})
afterAll(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

beforeEach(async () => {
  oneOffs = []
  series = []
  missed = new Set()
  calendarId = storedCalendarId('outlook', `calendar-${(calendars += 1)}`)
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId,
    summary: 'Work',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
})

async function sync(): Promise<void> {
  expect(await syncGoogleCalendar(OWNER, calendarId, new Date())).toMatchObject({ kind: 'synced' })
}

/** The calendar's rows with this title, by start. */
async function rowsOf(title: string) {
  return db
    .select()
    .from(events)
    .where(and(eq(events.userId, OWNER), eq(events.title, title)))
    .orderBy(asc(events.startAt))
}
const startsOf = async (title: string): Promise<number[]> =>
  (await rowsOf(title)).map((row) => row.startAt!.getTime())
const linksOf = () =>
  db
    .select()
    .from(googleEventLinks)
    .where(eq(googleEventLinks.calendarId, calendarId))
    .orderBy(asc(googleEventLinks.googleEventId))

/** Rows and links as stored, but for the marks every run moves on. */
async function snapshot(...titles: string[]) {
  return {
    rows: await Promise.all(titles.map(rowsOf)),
    links: (await linksOf()).map((link) => ({ ...link, updatedAt: null, expandedThrough: null })),
  }
}

describe('an item the list left out', () => {
  it('stays while the calendar still holds it, and goes once it is deleted', async () => {
    oneOffs = [graphEvent('absent-one', SLOT), graphEvent('absent-other', SLOT)]
    series = [weekly('absent-series')]
    await sync()
    const before = await snapshot('absent-one', 'absent-series')
    expect(before.rows[0]).toHaveLength(1)
    expect(before.rows[1]!.length).toBeGreaterThan(CHANGED_WEEK)

    missed = new Set(['absent-one', 'absent-series'])
    await sync()
    expect(await snapshot('absent-one', 'absent-series')).toEqual(before)

    oneOffs = oneOffs.filter(({ id }) => id !== 'absent-one')
    series = []
    await sync()
    expect(await rowsOf('absent-one')).toEqual([])
    expect(await rowsOf('absent-series')).toEqual([])
    expect(await rowsOf('absent-other')).toHaveLength(1)
  })

  it('comes back as new once it is restored', async () => {
    oneOffs = [graphEvent('back-one', SLOT), graphEvent('back-other', SLOT)]
    series = [weekly('back-series')]
    const [oneOff, repeating] = [oneOffs, series]
    await sync()
    const starts = await startsOf('back-series')
    oneOffs = oneOffs.slice(1)
    series = []
    await sync()
    expect(await rowsOf('back-one')).toEqual([])

    oneOffs = oneOff
    series = repeating
    await sync()
    expect(await rowsOf('back-one')).toHaveLength(1)
    expect(await startsOf('back-series')).toEqual(starts)
    const links = await linksOf()
    expect(links).toHaveLength(3)
    expect(links.every(({ state }) => state === 'active')).toBe(true)
  })
})

describe('a run that finds nothing changed', () => {
  it('writes the same rows and links', async () => {
    const one = weekly('same')
    one.exceptions = [exceptionOf(one, SLOT, MOVED)]
    one.cancelled = [dayOf(slotOf(CHANGED_WEEK + 1))]
    series = [one, weekly('same-odd', 3)]
    oneOffs = [graphEvent('same-one', SLOT)]
    await sync()
    const titles = ['same', 'same moved', 'same-odd', 'same-one']
    const before = await snapshot(...titles)
    await sync()
    expect(await snapshot(...titles)).toEqual(before)
  })
})

describe.each([
  ['a series', 1],
  ['a series imported as its occurrences', 3],
])('an undone change to %s', (_name, interval) => {
  const slot = interval === 1 ? SLOT : slotOf(interval)
  const moved = new Date(slot.getTime() + 3 * MS_PER_HOUR)

  it.each([
    ['moved', (one: Series) => void (one.exceptions = [exceptionOf(one, slot, moved)])],
    ['deleted', (one: Series) => void (one.cancelled = [dayOf(slot)])],
  ])('puts back an occurrence that was %s', async (change, apply) => {
    const id = `undone-${change}-${interval}`
    const one = weekly(id, interval)
    series = [one]
    await sync()
    const starts = await startsOf(id)
    expect(starts).toContain(slot.getTime())

    apply(one)
    await sync()
    expect(await startsOf(id)).toEqual(starts.filter((start) => start !== slot.getTime()))
    expect(await rowsOf(`${id} moved`)).toHaveLength(change === 'moved' ? 1 : 0)

    one.exceptions = []
    one.cancelled = []
    await sync()
    expect(await startsOf(id)).toEqual(starts)
    expect(await rowsOf(`${id} moved`)).toEqual([])
  })
})

it('keeps a moved occurrence marked completed, and puts no second one in its slot', async () => {
  const one = weekly('done')
  one.exceptions = [exceptionOf(one, SLOT, MOVED)]
  series = [one]
  await sync()
  await db.update(events).set({ status: 'completed' }).where(eq(events.title, 'done moved'))
  const starts = await startsOf('done')

  one.exceptions = []
  await sync()
  await sync()
  expect(await rowsOf('done moved')).toMatchObject([{ status: 'completed', startAt: MOVED }])
  expect(await startsOf('done')).toEqual(starts)
})

const levels = async (title: string): Promise<Map<number, string>> =>
  new Map((await rowsOf(title)).map((row) => [row.startAt!.getTime(), row.visibility]))

describe('the sharing of an occurrence deleted in Outlook and put back', () => {
  type Level = 'private' | 'busy' | 'friends' | 'public'
  /** A series and all its rows at `shared`, but for the row at `slot`, at `own`. */
  async function share(title: string, shared: Level, slot: Date, own: Level): Promise<void> {
    const [row] = await rowsOf(title)
    await db
      .update(eventSeries)
      .set({ visibility: shared })
      .where(eq(eventSeries.id, row!.seriesId!))
    await db.update(events).set({ visibility: shared }).where(eq(events.seriesId, row!.seriesId!))
    await db
      .update(events)
      .set({ visibility: own })
      .where(and(eq(events.seriesId, row!.seriesId!), eq(events.startAt, slot)))
  }

  it.each([
    ['public', 'private'],
    ['friends', 'busy'],
    ['public', 'friends'],
  ] as const)('is the strictest, in a %s series, after it stood at %s', async (shared, own) => {
    const title = `level-${shared}-${own}`
    const one = weekly(title)
    series = [one]
    await sync()
    await share(title, shared, SLOT, own)
    const before = await levels(title)
    expect(before.get(SLOT.getTime())).toBe(own)

    one.cancelled = [dayOf(SLOT)]
    await sync()
    expect((await levels(title)).has(SLOT.getTime())).toBe(false)

    one.cancelled = []
    await sync()
    expect(await levels(title)).toEqual(new Map(before).set(SLOT.getTime(), 'private'))
  })

  it('is the strictest when the series changed in the same run', async () => {
    const one = weekly('level-rebuilt')
    series = [one]
    await sync()
    await share('level-rebuilt', 'public', SLOT, 'private')
    const before = await levels('level-rebuilt')
    one.cancelled = [dayOf(SLOT)]
    await sync()

    one.cancelled = []
    one.master = { ...one.master, '@odata.etag': 'W/"level-rebuilt-2"' }
    await sync()
    expect(await levels('level-rebuilt')).toEqual(before)
  })
})

describe('an occurrence put back past the generated part of its series', () => {
  const MOVE_MS = 3 * MS_PER_HOUR
  const MINUTES_PER_HOUR = 60
  const LATER_HOUR = START_HOUR + 5
  const NEW_YORK = 'America/New_York'

  interface Case {
    readonly one: Series
    /** The time the series is imported at. */
    readonly now: number
    readonly far: Date
    /** An occurrence near it that nothing touches. */
    readonly beside: Date
  }

  /** `far` is ten weeks out: past the eight weeks the import generates. */
  const inUtc = (title: string): Case => ({
    one: weekly(title),
    now: Date.now(),
    far: slotOf(HORIZON_WEEKS + 2),
    beside: slotOf(HORIZON_WEEKS + 1),
  })
  /** Mondays at 09:00 in New York, whose clocks go forward on 14 March 2027, before `far`. */
  const acrossClockChange = (title: string): Case => {
    const one = weekly(title)
    const recurrence = structuredClone(one.master.recurrence!)
    recurrence.range.startDate = '2027-01-25'
    recurrence.range.recurrenceTimeZone = NEW_YORK
    one.master = {
      ...one.master,
      ...graphEvent(title, new Date('2027-01-25T14:00:00Z')),
      type: 'seriesMaster',
      originalStartTimeZone: NEW_YORK,
      recurrence,
    }
    return {
      one,
      now: Date.parse('2027-01-20T12:00:00Z'),
      far: new Date('2027-04-05T13:00:00Z'),
      beside: new Date('2027-03-29T13:00:00Z'),
    }
  }

  /** Runs `act` as if `weeks` weeks had passed since `now`. */
  async function after<T>(now: number, weeks: number, act: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['Date'], now: now + weeks * DAYS_PER_WEEK * MS_PER_DAY })
    return act().finally(() => vi.useRealTimers())
  }
  const sweep = (): Promise<number> => generateEvents(OWNER)

  const seriesIdOf = async (title: string): Promise<string> =>
    (await rowsOf(title)).find((row) => row.seriesId !== null)!.seriesId!
  /** Every row of the series is in the part its mark covers, and on a time of its own. */
  async function expectInsideMark(title: string): Promise<void> {
    const [stored] = await db
      .select()
      .from(eventSeries)
      .where(eq(eventSeries.id, await seriesIdOf(title)))
    const starts = await startsOf(title)
    expect(Math.max(...starts)).toBeLessThanOrEqual(stored!.generatedThrough!.getTime())
    expect(new Set(starts).size).toBe(starts.length)
  }

  const CHANGES = {
    deleted: ({ one, far }: Case) => void (one.cancelled = [dayOf(far)]),
    moved: ({ one, far }: Case) =>
      void (one.exceptions = [exceptionOf(one, far, new Date(far.getTime() + MS_PER_HOUR))]),
  }

  /** Imports a public series whose `far` occurrence was changed, then puts it back. */
  async function putBack(at: Case, change: keyof typeof CHANGES, etag?: string): Promise<string> {
    const title = at.one.master.id
    CHANGES[change](at)
    series = [at.one]
    await after(at.now, 0, sync)
    const id = await seriesIdOf(title)
    await db.update(eventSeries).set({ visibility: 'public' }).where(eq(eventSeries.id, id))
    await db.update(events).set({ visibility: 'public' }).where(eq(events.title, title))
    at.one.cancelled = []
    at.one.exceptions = []
    if (etag) at.one.master = { ...at.one.master, '@odata.etag': etag }
    await after(at.now, 0, sync)
    return id
  }

  describe.each([
    ['in UTC', inUtc],
    ['across a clock change', acrossClockChange],
  ])('%s', (zone, caseOf) => {
    it.each([
      ['deleted', 'unchanged'],
      ['deleted', 'changed in the same run'],
      ['deleted', 'changed later'],
      ['moved', 'unchanged'],
      ['moved', 'changed in the same run'],
      ['moved', 'changed later'],
    ] as const)(
      'is private once the series reaches it, when it was %s and the series is %s',
      async (change, when) => {
        const title = `far ${zone} ${change} ${when}`
        const at = caseOf(title)
        await putBack(at, change, when === 'changed in the same run' ? 'W/"again"' : undefined)
        expect(await rowsOf(`${title} moved`)).toEqual([])
        expect((await levels(title)).has(at.far.getTime())).toBe(false)
        expect(await linksOf()).toMatchObject([
          { kind: 'series', state: 'active' },
          { kind: 'cancelled', state: 'active', eventId: null },
        ])
        await expectInsideMark(title)
        const held = await snapshot(title)
        if (when === 'changed later') at.one.master['@odata.etag'] = 'W/"later"'
        await after(at.now, 0, sync)
        if (when === 'unchanged') expect(await snapshot(title)).toEqual(held)
        else expect((await levels(title)).has(at.far.getTime())).toBe(false)

        await after(at.now, 4, sweep)
        const swept = await levels(title)
        expect(swept.has(at.far.getTime())).toBe(false)
        expect(swept.get(at.beside.getTime())).toBe('public')

        await after(at.now, 4, sync)
        expect(await levels(title)).toEqual(new Map(swept).set(at.far.getTime(), 'private'))
        await after(at.now, 4, sync)
        await after(at.now, 5, sweep)
        expect((await levels(title)).get(at.far.getTime())).toBe('private')
        expect(await linksOf()).toHaveLength(1)
        await expectInsideMark(title)
      },
    )

    /** What the person does to the row at `far` once it is back, and where it stands then. */
    type Edit = (id: string, seriesId: string, far: Date) => Promise<Date | null>
    const EDITS = {
      'is deleted': async (id) => {
        expect(await deleteEventFor(OWNER, { id })).not.toHaveProperty('error')
        return null
      },
      'is moved': async (id, _seriesId, far) => {
        const startAt = new Date(far.getTime() + MOVE_MS)
        const endAt = new Date(startAt.getTime() + MS_PER_HOUR)
        const move = { id, startAt: startAt.toISOString(), endAt: endAt.toISOString() }
        expect(await updateEventFor(OWNER, move)).not.toHaveProperty('error')
        return startAt
      },
      'gets a new time with its series': async (_id, seriesId, far) => {
        const startMinutes = LATER_HOUR * MINUTES_PER_HOUR
        const edit = { id: seriesId, startMinutes }
        expect(await updateSeriesFor(OWNER, edit)).not.toHaveProperty('error')
        return new Date(far.getTime() + (LATER_HOUR - START_HOUR) * MS_PER_HOUR)
      },
    } satisfies Record<string, Edit>

    it.each(
      (['deleted', 'moved'] as const).flatMap((change) =>
        (Object.keys(EDITS) as (keyof typeof EDITS)[]).map((edit) => [change, edit] as const),
      ),
    )('stays as the person left it, when it was %s and then %s', async (change, edit) => {
      const title = `act ${zone} ${change} ${edit}`
      const at = caseOf(title)
      const seriesId = await putBack(at, change)
      await after(at.now, 4, sweep)
      await after(at.now, 4, sync)
      const row = (await rowsOf(title)).find(
        ({ startAt }) => startAt!.getTime() === at.far.getTime(),
      )!
      const stands = await after(at.now, 4, () => EDITS[edit](row.id, seriesId, at.far))

      await after(at.now, 8, sweep)
      await after(at.now, 8, sync)
      await after(at.now, 8, sweep)
      const day = (await rowsOf(title)).filter(({ startAt }) => dayOf(startAt!) === dayOf(at.far))
      expect(day.map(({ startAt, visibility }) => ({ startAt, visibility }))).toEqual(
        stands ? [{ startAt: stands, visibility: 'private' }] : [],
      )
      await expectInsideMark(title)
    })

    it.each(['deleted', 'moved'] as const)(
      'takes the time its series was given before it was back, when it was %s',
      async (change) => {
        const title = `early ${zone} ${change}`
        const at = caseOf(title)
        const seriesId = await putBack(at, change)
        const stands = await after(at.now, 0, () =>
          EDITS['gets a new time with its series']('', seriesId, at.far),
        )
        await expectInsideMark(title)
        await after(at.now, 4, sweep)
        expect(await startsOf(title)).not.toContain(stands.getTime())
        await after(at.now, 4, sync)
        await after(at.now, 5, sweep)
        const found = await levels(title)
        expect(found.get(stands.getTime())).toBe('private')
        expect(found.has(at.far.getTime())).toBe(false)
        await expectInsideMark(title)
      },
    )
  })

  it('takes the time Outlook gave its series in the same run', async () => {
    const at = inUtc('far-retimed')
    CHANGES.deleted(at)
    series = [at.one]
    await sync()
    const later = new Date(MONDAY_SLOT.getTime() + MOVE_MS)
    const { start, end } = graphEvent('far-retimed', later)
    at.one.cancelled = []
    at.one.master = { ...at.one.master, start, end, '@odata.etag': 'W/"again"' }
    await sync()
    await db
      .update(eventSeries)
      .set({ visibility: 'public' })
      .where(eq(eventSeries.title, 'far-retimed'))
    const stands = new Date(at.far.getTime() + MOVE_MS)
    await after(at.now, 4, sweep)
    expect(await startsOf('far-retimed')).not.toContain(stands.getTime())
    await after(at.now, 4, sync)
    expect((await levels('far-retimed')).get(stands.getTime())).toBe('private')
    await expectInsideMark('far-retimed')
  })

  it('puts nothing past the end of its series', async () => {
    const at = inUtc('far-ended')
    at.one.master.recurrence!.range = {
      type: 'endDate',
      startDate: dayOf(MONDAY_SLOT),
      endDate: dayOf(at.beside),
      recurrenceTimeZone: 'UTC',
    }
    await putBack(at, 'moved')
    for (const weeks of [4, 8]) {
      await after(at.now, weeks, sweep)
      await after(at.now, weeks, sync)
    }
    expect((await startsOf('far-ended')).at(-1)).toBe(at.beside.getTime())
    expect(await rowsOf('far-ended moved')).toEqual([])
    await expectInsideMark('far-ended')
  })

  it.each(['deleted', 'moved'] as const)(
    'comes back private and once in an all-day series, when it was %s',
    async (change) => {
      const title = `far-all-day-${change}`
      const day = (week: number): Date =>
        new Date(slotOf(week).getTime() - START_HOUR * MS_PER_HOUR)
      allDay.add(title)
      const one = weekly(title)
      one.master = {
        ...one.master,
        isAllDay: true,
        start: graphTime(day(0)),
        end: graphTime(new Date(day(0).getTime() + MS_PER_DAY)),
      }
      const at = { ...inUtc(title), one, far: day(HORIZON_WEEKS + 2) }
      if (change === 'deleted') one.cancelled = [dayOf(at.far)]
      else {
        const start = new Date(at.far.getTime() + MS_PER_DAY)
        const end = graphTime(new Date(start.getTime() + MS_PER_DAY))
        one.exceptions = [{ ...exceptionOf(one, at.far, start), isAllDay: true, end }]
      }
      series = [one]
      await sync()
      one.cancelled = []
      one.exceptions = []
      await sync()
      await after(at.now, 4, sweep)
      await after(at.now, 4, sync)
      const back = (await rowsOf(title)).filter(
        ({ startAt }) => startAt!.getTime() === at.far.getTime(),
      )
      expect(back).toMatchObject([{ allDay: true, visibility: 'private' }])

      await after(at.now, 4, () => deleteEventFor(OWNER, { id: back[0]!.id }))
      await after(at.now, 5, sync)
      expect(await startsOf(title)).not.toContain(at.far.getTime())
      expect(await rowsOf(`${title} moved`)).toEqual([])
    },
  )
})
