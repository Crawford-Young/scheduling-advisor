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

import { and, asc, eq, ne } from 'drizzle-orm'
import { db } from '@/db'
import {
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  sessionSharingChoices,
  users,
} from '@/db/schema'
import { storedCalendarId } from '@/lib/calendar-provider'
import type { OutlookEvent } from '@/lib/outlook-events'
import { HORIZON_WEEKS, wallClockToUtc } from '@/lib/series-generation'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { keepPrivateOffers } from '@/server/core/sharing-choices'
import { generateEvents } from '@/server/generation'
import { setImportCalendarSelected } from '@/server/google-import/manage'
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

/** A weekly rule as Outlook states one: a wall-clock start on its first date, in a zone. */
interface Rule {
  readonly date: string
  readonly weekday?: string
  readonly startMinutes: number
  readonly minutes: number
  readonly timeZone: string
}
const MINUTES_PER_HOUR = 60
const MS_PER_MINUTE = 60_000
const startOn = ({ timeZone, startMinutes }: Rule, date: string): Date => {
  const [year, month, day] = date.split('-').map(Number)
  const hour = Math.floor(startMinutes / MINUTES_PER_HOUR)
  const minute = startMinutes % MINUTES_PER_HOUR
  return wallClockToUtc(timeZone, year!, month! - 1, day!, hour, minute, 0, 0)
}

/** The master of `one` with this rule, told apart by `version` as an etag does. */
function ruled(one: Series, rule: Rule, version: number): void {
  const { id } = one.master
  const start = startOn(rule, rule.date)
  const end = graphTime(new Date(start.getTime() + rule.minutes * MS_PER_MINUTE))
  const recurrence = structuredClone(weekly(id).master.recurrence!)
  Object.assign(recurrence.pattern, { daysOfWeek: [rule.weekday ?? 'monday'] })
  Object.assign(recurrence.range, { startDate: rule.date, recurrenceTimeZone: rule.timeZone })
  one.master = {
    ...graphEvent(id, start, { end, recurrence, type: 'seriesMaster' }),
    '@odata.etag': `W/"${id}-${version}"`,
    originalStartTimeZone: rule.timeZone,
  }
}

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
  /** A series and all its rows at `shared`, but for the row at `slot`, which the person puts at `own`. */
  async function share(title: string, shared: Level, slot: Date, own: Level): Promise<void> {
    const [row] = await rowsOf(title)
    await db
      .update(eventSeries)
      .set({ visibility: shared })
      .where(eq(eventSeries.id, row!.seriesId!))
    await db.update(events).set({ visibility: shared }).where(eq(events.seriesId, row!.seriesId!))
    const chosen = (await rowsOf(title)).find(({ startAt }) => +startAt! === +slot)!
    expect(await updateEventFor(OWNER, { id: chosen.id, visibility: own })).not.toHaveProperty(
      'error',
    )
  }

  it.each([
    ['public', 'private'],
    ['friends', 'busy'],
    ['public', 'friends'],
  ] as const)('is private, in a %s series, for one chosen at %s', async (shared, own) => {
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

  it('is private where nobody chose one', async () => {
    const one = weekly('level-untouched')
    series = [one]
    await sync()
    await share('level-untouched', 'public', slotOf(CHANGED_WEEK + 1), 'private')
    const before = await levels('level-untouched')
    one.cancelled = [dayOf(SLOT)]
    await sync()
    one.cancelled = []
    await sync()
    expect(before.get(SLOT.getTime())).toBe('public')
    expect(await levels('level-untouched')).toEqual(before.set(SLOT.getTime(), 'private'))
  })

  it('is private when the series changed in the same run', async () => {
    const one = weekly('level-rebuilt')
    series = [one]
    await sync()
    await share('level-rebuilt', 'public', SLOT, 'friends')
    const before = await levels('level-rebuilt')
    one.cancelled = [dayOf(SLOT)]
    await sync()

    one.cancelled = []
    one.master = { ...one.master, '@odata.etag': 'W/"level-rebuilt-2"' }
    await sync()
    expect(await levels('level-rebuilt')).toEqual(before.set(SLOT.getTime(), 'private'))
  })
})

describe('an occurrence put back past the generated part of its series', () => {
  const MOVE_MS = 3 * MS_PER_HOUR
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

  /** The level an occurrence comes back at; a link holds its place until then. */
  const BACK = 'private'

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
      'keeps its level once the series reaches it, when it was %s and the series is %s',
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
        const stored = await snapshot(title)
        if (when === 'changed later') at.one.master['@odata.etag'] = 'W/"later"'
        await after(at.now, 0, sync)
        if (when === 'unchanged') expect(await snapshot(title)).toEqual(stored)
        else expect((await levels(title)).has(at.far.getTime())).toBe(false)

        await after(at.now, 4, sweep)
        const swept = await levels(title)
        expect(swept.has(at.far.getTime())).toBe(false)
        expect(swept.get(at.beside.getTime())).toBe('public')

        await after(at.now, 4, sync)
        expect(await levels(title)).toEqual(new Map(swept).set(at.far.getTime(), BACK))
        await after(at.now, 4, sync)
        await after(at.now, 5, sweep)
        expect((await levels(title)).get(at.far.getTime())).toBe(BACK)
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
        stands ? [{ startAt: stands, visibility: BACK }] : [],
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
        expect((await levels(title)).has(stands.getTime())).toBe(false)
        await after(at.now, 4, sync)
        await after(at.now, 5, sweep)
        const found = await levels(title)
        expect(found.get(stands.getTime())).toBe(BACK)
        expect(found.has(at.far.getTime())).toBe(false)
        await expectInsideMark(title)
      },
    )
  })

  it('takes the time Outlook gave its series in the same run', async () => {
    const at = inUtc('far-retimed')
    CHANGES.moved(at)
    series = [at.one]
    await sync()
    const later = new Date(MONDAY_SLOT.getTime() + MOVE_MS)
    const { start, end } = graphEvent('far-retimed', later)
    at.one.exceptions = []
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
    'comes back once, at its level, in an all-day series, when it was %s',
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
      // Its days are imported one by one, each as private as a new import is.
      expect(back).toMatchObject([{ allDay: true, seriesId: null, visibility: 'private' }])

      await after(at.now, 4, () => deleteEventFor(OWNER, { id: back[0]!.id }))
      await after(at.now, 5, sync)
      expect(await startsOf(title)).not.toContain(at.far.getTime())
      expect(await rowsOf(`${title} moved`)).toEqual([])
    },
  )
})

describe('the level of an occurrence that was moved or deleted', () => {
  const STEPS = {
    move: (one: Series) => void (one.exceptions = [exceptionOf(one, SLOT, MOVED)]),
    'move back': (one: Series) => void (one.exceptions = []),
    delete: (one: Series) => {
      one.cancelled = [dayOf(SLOT)]
      one.exceptions = []
    },
    restore: (one: Series) => void (one.cancelled = []),
    'restore moved': (one: Series) => {
      STEPS.restore(one)
      STEPS.move(one)
    },
    'new hour': (one: Series) => {
      const date = dayOf(MONDAY_SLOT)
      const startMinutes = (START_HOUR + 1) * MINUTES_PER_HOUR
      ruled(one, { date, startMinutes, minutes: MINUTES_PER_HOUR, timeZone: 'UTC' }, 2)
    },
  } satisfies Record<string, (one: Series) => void>
  type Step = keyof typeof STEPS

  /** Imports a series, shares its every session, and reads the calendar after each of `runs`. */
  async function walk(title: string, runs: readonly (readonly Step[])[]): Promise<void> {
    const one = weekly(title)
    series = [one]
    await sync()
    await db.update(eventSeries).set({ visibility: 'public' }).where(eq(eventSeries.title, title))
    await db.update(events).set({ visibility: 'public' }).where(eq(events.title, title))
    for (const steps of runs) {
      for (const step of steps) STEPS[step](one)
      await sync()
    }
  }
  /** The levels on the day of `SLOT`, and those of every other session. */
  async function levelsOf(title: string): Promise<{ own: string[]; others: Set<string> }> {
    const rows = [...(await rowsOf(title)), ...(await rowsOf(`${title} moved`))]
    const isOwn = ({ startAt }: { startAt: Date | null }) => dayOf(startAt!) === dayOf(SLOT)
    return {
      own: rows.filter(isOwn).map(({ visibility }) => visibility),
      others: new Set(rows.filter((row) => !isOwn(row)).map(({ visibility }) => visibility)),
    }
  }

  it.each<[readonly (readonly Step[])[]]>([
    [[['move'], ['delete'], ['restore']]],
    [[['move', 'delete'], ['restore']]],
    [[['move'], ['delete', 'restore']]],
    [[['move'], ['delete'], ['restore moved']]],
    [[['move'], ['delete'], ['restore moved'], ['move back']]],
    [[['move'], ['move back'], ['delete'], ['restore']]],
    [[['delete'], ['restore']]],
    [[['delete'], ['restore'], ['delete'], ['restore']]],
    [[['delete'], ['restore moved']]],
    [[['delete'], ['restore moved'], ['move back']]],
    [[['delete'], ['restore', 'new hour']]],
    [[['delete'], ['new hour'], ['restore']]],
    [[['delete', 'new hour'], ['restore']]],
    [[['move'], ['delete', 'new hour'], ['restore']]],
    [[['move'], ['delete'], ['restore', 'new hour']]],
    [[['delete'], ['restore'], ['new hour']]],
  ])('is private once it is back: %j', async (runs) => {
    const title = `back ${JSON.stringify(runs)}`
    await walk(title, runs)
    expect(await levelsOf(title)).toEqual({ own: ['private'], others: new Set(['public']) })
    await sync()
    expect(await levelsOf(title)).toEqual({ own: ['private'], others: new Set(['public']) })
  })

  it('is as it was when no run read the change', async () => {
    const title = 'back unread'
    await walk(title, [['move', 'delete', 'restore']])
    expect(await levelsOf(title)).toEqual({ own: ['public'], others: new Set(['public']) })
  })

  it.each([
    ['later that day', 17, 'public'],
    ['earlier, and later again', 1, 'public'],
    ['later that day, one chosen before', 17, 'friends'],
    ['earlier, and later again, one chosen before', 1, 'friends'],
  ] as const)('is private past the generated part, its series moved %s', async (...given) => {
    const [, hour, chosen] = given
    const title = `back late ${hour} ${chosen}`
    const NINE: Rule = {
      date: '2027-03-01',
      startMinutes: START_HOUR * MINUTES_PER_HOUR,
      minutes: MINUTES_PER_HOUR,
      timeZone: 'UTC',
    }
    const LAST = '2027-04-26'
    const now = Date.parse('2027-03-01T12:00:30Z')
    const run = async (weeks: number, act: () => Promise<unknown>): Promise<void> => {
      vi.useFakeTimers({ toFake: ['Date'], now: now + weeks * DAYS_PER_WEEK * MS_PER_DAY })
      await act().finally(() => vi.useRealTimers())
    }
    const one = weekly(title)
    ruled(one, NINE, 1)
    series = [one]
    await run(0, sync)
    await db.update(eventSeries).set({ visibility: 'public' }).where(eq(eventSeries.title, title))
    await db.update(events).set({ visibility: 'public' }).where(eq(events.title, title))
    if (chosen !== 'public') {
      const { id } = (await rowsOf(title)).find(({ startAt }) => dayOf(startAt!) === LAST)!
      await run(0, () => updateEventFor(OWNER, { id, visibility: chosen }))
    }
    one.cancelled = [LAST]
    await run(0, sync)
    one.cancelled = []
    await run(0, sync)
    const last = async (): Promise<string[]> =>
      (await rowsOf(title))
        .filter(({ startAt }) => dayOf(startAt!) === LAST)
        .map(({ visibility }) => visibility)
    expect(await last()).toEqual(['private'])
    ruled(one, { ...NINE, startMinutes: hour * MINUTES_PER_HOUR }, 2)
    await run(0, sync)
    ruled(one, { ...NINE, startMinutes: 17 * MINUTES_PER_HOUR }, 3)
    await run(0, sync)
    expect(await last()).toEqual([])
    await run(1, () => generateEvents(OWNER))
    expect(await last()).toEqual([])
    await run(1, sync)
    expect(await last()).toEqual(['private'])
    expect(await linksOf()).toHaveLength(1)
    // The first day's session had begun, so the one a later hour puts there has no level to keep.
    const others = (await rowsOf(title)).filter(
      ({ startAt }) => ![NINE.date, LAST].includes(dayOf(startAt!)),
    )
    expect(new Set(others.map(({ visibility }) => visibility))).toEqual(new Set(['public']))
  })

  it('is private once its series ends before it and goes on again', async () => {
    const title = 'back ended'
    await walk(title, [['delete'], ['restore']])
    const [one] = series
    const { recurrence } = one!.master
    const range = { type: 'endDate', endDate: dayOf(slotOf(CHANGED_WEEK - 1)) }
    const until = structuredClone(recurrence!)
    Object.assign(until.range, range)
    one!.master = { ...one!.master, recurrence: until, '@odata.etag': 'W/"ended"' }
    await sync()
    expect((await levelsOf(title)).own).toEqual([])
    one!.master = { ...one!.master, recurrence, '@odata.etag': 'W/"goes-on"' }
    await sync()
    expect((await levelsOf(title)).own).toEqual(['private'])
  })
})

describe('the level of an occurrence put back as its series changes', () => {
  const FIRST = '2027-03-01'
  const TUESDAY = { date: '2027-03-02', weekday: 'tuesday' }
  const hours = (hour: number): number => hour * MINUTES_PER_HOUR
  const mondays = (timeZone: string, startMinutes: number): Rule => ({
    date: FIRST,
    startMinutes,
    minutes: MINUTES_PER_HOUR,
    timeZone,
  })
  const NINE = hours(START_HOUR)
  const NEAR = '2027-03-29'
  const FAR = '2027-04-26'
  const PAST = '2027-05-03'
  const NIGHT = 30
  const AFTER_FAR = [1, 2, 3, 4, 5]
  const dateIn = (timeZone: string, instant: Date): string =>
    instant.toLocaleDateString('en-CA', { timeZone })

  describe.each(['in the same run', 'one run later'])('%s', (when) => {
    it.each<[string, Rule, Rule, string, string]>([
      ['an earlier hour', mondays('UTC', hours(17)), mondays('UTC', NINE), FAR, FAR],
      ['an earlier hour', mondays('UTC', hours(17)), mondays('UTC', NINE), PAST, PAST],
      [
        'a zone to the west',
        mondays('Asia/Tokyo', NINE),
        mondays('America/New_York', NINE),
        PAST,
        PAST,
      ],
      [
        'a zone and an hour',
        mondays('America/New_York', NIGHT),
        mondays('America/Los_Angeles', NINE),
        PAST,
        PAST,
      ],
      [
        'a zone to the east',
        mondays('America/New_York', hours(20)),
        mondays('Asia/Tokyo', hours(20)),
        PAST,
        PAST,
      ],
      [
        'another weekday',
        mondays('UTC', NINE),
        { ...mondays('UTC', NINE), ...TUESDAY },
        NEAR,
        '2027-03-30',
      ],
      [
        'another weekday',
        mondays('UTC', NINE),
        { ...mondays('UTC', NINE), ...TUESDAY },
        PAST,
        '2027-05-04',
      ],
    ])('stays private with %s (%#)', async (_name, before, then, date, lands) => {
      const title = `level ${before.timeZone} ${date} ${then.timeZone} ${lands} ${when}`
      const now = Date.parse('2027-03-01T12:00:00Z')
      const run = async (weeks: number, act: () => Promise<unknown>): Promise<void> => {
        vi.useFakeTimers({ toFake: ['Date'], now: now + weeks * DAYS_PER_WEEK * MS_PER_DAY })
        await act().finally(() => vi.useRealTimers())
      }
      const one = weekly(title)
      ruled(one, before, 1)
      const slot = startOn(before, date)
      one.exceptions = [exceptionOf(one, slot, new Date(slot.getTime() + 2 * MS_PER_HOUR))]
      series = [one]
      await run(0, sync)
      const stored = and(eq(eventSeries.userId, OWNER), eq(eventSeries.title, title))
      await db.update(eventSeries).set({ visibility: 'public' }).where(stored)
      await db.update(events).set({ visibility: 'public' }).where(eq(events.title, title))
      const moved = eq(events.title, `${title} moved`)
      await db.update(events).set({ visibility: 'private' }).where(moved)

      one.exceptions = []
      if (when === 'one run later') await run(0, sync)
      ruled(one, then, 2)
      await run(0, sync)
      const found = async (): Promise<string[]> =>
        (await rowsOf(title))
          .filter((row) => dateIn(then.timeZone, row.startAt!) === lands)
          .map((row) => row.visibility)
      expect(['', 'private']).toContain((await found()).join())
      for (const weeks of AFTER_FAR.slice(0, date === NEAR ? 2 : undefined)) {
        await run(weeks, () => generateEvents(OWNER))
        expect(['', 'private']).toContain((await found()).join())
        await run(weeks, sync)
        expect(['', 'private']).toContain((await found()).join())
      }
      expect(await found()).toEqual(['private'])
      const starts = await startsOf(title)
      expect(new Set(starts).size).toBe(starts.length)
    })
  })
})

// The record of a choice is kept by series, whichever provider the series came
// from: these walk an Outlook one through each place that reads or writes it.
describe('a session the person made private in an Outlook series', () => {
  const WEEK_AFTER = slotOf(CHANGED_WEEK + 1)
  const TUESDAY_RULE: Rule = {
    date: dayOf(new Date(MONDAY_SLOT.getTime() + MS_PER_DAY)),
    weekday: 'tuesday',
    startMinutes: START_HOUR * MINUTES_PER_HOUR,
    minutes: MINUTES_PER_HOUR,
    timeZone: 'UTC',
  }
  const TEN: Rule = {
    ...TUESDAY_RULE,
    date: dayOf(MONDAY_SLOT),
    weekday: 'monday',
    startMinutes: (START_HOUR + 1) * MINUTES_PER_HOUR,
  }
  const NINE: Rule = { ...TEN, startMinutes: START_HOUR * MINUTES_PER_HOUR }

  /** Imports a series whose every session is shared, and gives its id. */
  async function importOpen(one: Series): Promise<string> {
    series = [one]
    await sync()
    const { seriesId } = (await rowsOf(one.master.id))[0]!
    await open(seriesId!)
    return seriesId!
  }
  /** Shares the series and its sessions, as the person would before choosing for one. */
  async function open(seriesId: string): Promise<void> {
    const moved = `${series[0]!.master.id} moved`
    await db.update(eventSeries).set({ visibility: 'public' }).where(eq(eventSeries.id, seriesId))
    await db
      .update(events)
      .set({ visibility: 'public' })
      .where(and(eq(events.seriesId, seriesId), ne(events.title, moved)))
  }
  async function hide(title: string, slot: Date): Promise<string> {
    const { id } = (await rowsOf(title)).find(({ startAt }) => +startAt! === +slot)!
    const saved = await updateEventFor(OWNER, { id, visibility: 'private' })
    expect(saved).not.toHaveProperty('error')
    return id
  }
  const choicesOf = (seriesId: string) =>
    db.select().from(sessionSharingChoices).where(eq(sessionSharingChoices.seriesId, seriesId))
  /** The local days (UTC here) whose session is private. */
  const hiddenDays = async (title: string): Promise<string[]> =>
    (await rowsOf(title))
      .filter(({ visibility }) => visibility === 'private')
      .map(({ startAt }) => dayOf(startAt!))
  const HIDDEN_DAY = dayOf(SLOT)
  const beside = (days: number): string => dayOf(new Date(SLOT.getTime() + days * MS_PER_DAY))

  it('stays private as the organiser changes the rule, cancels it and puts it back', async () => {
    const title = 'round-trip'
    const one = weekly(title)
    const seriesId = await importOpen(one)
    await hide(title, SLOT)
    expect(await hiddenDays(title)).toEqual([HIDDEN_DAY])

    ruled(one, TEN, 2)
    await sync()
    expect(await hiddenDays(title)).toEqual([HIDDEN_DAY])

    one.cancelled = [HIDDEN_DAY]
    await sync()
    expect(await hiddenDays(title)).toEqual([])

    ruled(one, NINE, 3)
    await sync()
    expect(await hiddenDays(title)).toEqual([])

    one.cancelled = []
    await sync()
    expect(await hiddenDays(title)).toEqual([HIDDEN_DAY])

    // Mondays become Tuesdays: the session on each side of its day is private.
    ruled(one, TUESDAY_RULE, 4)
    await sync()
    expect(await hiddenDays(title)).toEqual(expect.arrayContaining([beside(-6), beside(1)]))

    ruled(one, NINE, 5)
    await sync()
    expect(await hiddenDays(title)).toContain(HIDDEN_DAY)
    expect(await choicesOf(seriesId)).toMatchObject([
      { originalStartAt: SLOT, timeZone: 'UTC', visibility: 'private', onRule: true },
    ])
  })

  it('stays private when it is moved and put back as the rule changes', async () => {
    const title = 'round-trip-moved'
    const one = weekly(title)
    await importOpen(one)
    await hide(title, SLOT)
    one.exceptions = [exceptionOf(one, SLOT, MOVED)]
    await sync()
    expect(await rowsOf(`${title} moved`)).toMatchObject([{ visibility: 'private' }])

    one.exceptions = []
    ruled(one, TEN, 2)
    await sync()
    expect(await hiddenDays(title)).toEqual([HIDDEN_DAY])
  })

  it('is offered Keep private once the organiser moves it, and the choice then holds', async () => {
    const title = 'keep-private'
    const one = weekly(title)
    one.exceptions = [exceptionOf(one, SLOT, MOVED)]
    const seriesId = await importOpen(one)
    const [moved] = await rowsOf(`${title} moved`)
    expect(moved).toMatchObject({ seriesId, visibility: 'private' })
    expect((await keepPrivateOffers(OWNER)).has(moved!.id)).toBe(true)

    await updateEventFor(OWNER, { id: moved!.id, visibility: 'private' })
    expect((await keepPrivateOffers(OWNER)).has(moved!.id)).toBe(false)
    expect(await choicesOf(seriesId)).toMatchObject([
      { originalStartAt: SLOT, visibility: 'private', onRule: true },
    ])

    one.exceptions = []
    ruled(one, TEN, 2)
    await sync()
    expect(await hiddenDays(title)).toEqual([HIDDEN_DAY])
  })

  it('is recorded and held after its calendar is deselected and selected again', async () => {
    const title = 'released'
    const one = weekly(title)
    const seriesId = await importOpen(one)
    await hide(title, SLOT)
    const select = async (selected: boolean): Promise<void> => {
      await setImportCalendarSelected(OWNER, calendarId, selected, new Date())
    }
    await select(false)
    expect(await linksOf()).toMatchObject([{ state: 'detached', kind: 'series', seriesId }])
    await hide(title, WEEK_AFTER)
    const slots = (await choicesOf(seriesId)).map(({ originalStartAt }) => +originalStartAt)
    expect(slots.sort()).toEqual([+SLOT, +WEEK_AFTER])

    await select(true)
    ruled(one, TEN, 2)
    await sync()
    expect(await hiddenDays(title)).toEqual([HIDDEN_DAY, dayOf(WEEK_AFTER)])
    expect((await rowsOf(title))[0]!.seriesId).toBe(seriesId)
  })
})

/** Seeds the random runs try; `IMPORT_RANDOM_SEEDS` asks for more. */
const SEEDS = Number(process.env.IMPORT_RANDOM_SEEDS ?? 40)

describe('any mix of changes over several syncs', () => {
  const STEPS = 8
  const WEEKS_TOUCHED = 11
  const LAST_WEEK = 30
  const CHANGES_PER_STEP = 4
  const FAR_DATES = 5
  // Off the minute, so that no sweep's window ends on a slot to the millisecond.
  const NOW = Date.parse('2027-03-01T12:00:30Z')
  const MONDAY_DATE = Date.parse('2027-03-01')
  const THURSDAY_OFFSET = 3
  const ZONES = ['UTC', 'Asia/Tokyo', 'America/New_York', 'America/Los_Angeles']
  const STARTS = [30, 9 * MINUTES_PER_HOUR, 17 * MINUTES_PER_HOUR, 23 * MINUTES_PER_HOUR]
  const LENGTHS = [30, 60, 90]
  const LEVELS = ['public', 'friends', 'busy', 'private'] as const
  type Level = (typeof LEVELS)[number]
  /** An occurrence's row as last seen: its level, and when it starts. */
  interface Seen {
    readonly level: Level
    readonly startAt: number
  }

  /** Mulberry32: the same draws for the same seed. */
  function draws(seed: number): <T>(from: readonly T[]) => T {
    let state = seed
    return (from) => {
      state = (state + 0x6d2b79f5) | 0
      let t = Math.imul(state ^ (state >>> 15), state | 1)
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
      return from[((t ^ (t >>> 14)) >>> 0) % from.length]!
    }
  }

  beforeEach(async () => {
    await db.delete(googleEventLinks).where(eq(googleEventLinks.userId, OWNER))
    await db.delete(events).where(eq(events.userId, OWNER))
    await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
  })

  it.each(
    [false, true].flatMap((deletes) =>
      Array.from({ length: SEEDS }, (_, seed) => ({
        seed,
        deletes,
        kind: deletes ? 'deletions' : 'no deletion',
      })),
    ),
  )(
    'leaves no occurrence more visible than it was ($kind, seed $seed)',
    async ({ seed, deletes }) => {
      const draw = draws(seed)
      const title = `random ${seed}`
      const steps: string[] = []
      const twice = draw([true, false])
      const dates = Array.from({ length: LAST_WEEK }, (_, week) => {
        const monday = MONDAY_DATE + week * DAYS_PER_WEEK * MS_PER_DAY
        const days = twice ? [monday, monday + THURSDAY_OFFSET * MS_PER_DAY] : [monday]
        return days.map((day) => dayOf(new Date(day)))
      }).flat()
      let now = NOW
      let version = 1
      let rule: Rule = {
        date: dates[0]!,
        startMinutes: draw(STARTS),
        minutes: draw(LENGTHS),
        timeZone: draw(ZONES),
      }
      /** The zone of the rule Cybond last read. */
      let readZone = rule.timeZone
      const one = weekly(title)
      const moves = new Map<string, number>()
      /** The occurrences deleted at the provider; one moved before may come back moved. */
      const gone = new Set<string>()
      const seen = new Map<string, Seen>()
      /** The occurrences with a level of their own: moved, or given one by the person. */
      const own = new Set<string>()
      /** A deletion a run has read: its occurrence is private from then on. */
      const readGone = (): void => {
        for (const date of gone) {
          own.add(date)
          seen.set(date, { level: 'private', startAt: startOn(rule, date).getTime() })
        }
      }
      const dateIn = (instant: Date): string =>
        instant.toLocaleDateString('en-CA', { timeZone: readZone })

      const upcoming = (): string[] => {
        const last = now + WEEKS_TOUCHED * DAYS_PER_WEEK * MS_PER_DAY
        return dates.filter((date) => {
          const slot = startOn(rule, date).getTime()
          return slot > now && slot < last
        })
      }
      /** States the calendar as it is now, for the next read. */
      const state = (): void => {
        ruled(one, rule, version)
        if (twice) one.master.recurrence!.pattern.daysOfWeek = ['monday', 'thursday']
        one.cancelled = [...gone]
        const listed = [...moves].filter(([date]) => !gone.has(date))
        one.exceptions = listed.map(([date, hours]) => {
          const slot = startOn(rule, date)
          const start = new Date(slot.getTime() + hours * MS_PER_HOUR)
          return { ...exceptionOf(one, slot, start), subject: `${title} moved ${date}` }
        })
        series = [one]
      }
      const run = async (act: () => Promise<unknown>): Promise<void> => {
        vi.useFakeTimers({ toFake: ['Date'], now })
        await act().finally(() => vi.useRealTimers())
      }
      const rows = async () =>
        (await db.select().from(events).where(eq(events.userId, OWNER))).map((row) => ({
          ...row,
          startAt: row.startAt!,
          date: / moved (.+)$/.exec(row.title)?.[1] ?? dateIn(row.startAt!),
          moved: row.title !== title,
        }))
      const stored = async () => (await db.select().from(eventSeries))[0]!

      /** Checks every upcoming row against the one last seen for its occurrence. */
      const check = async (): Promise<void> => {
        const trace = `seed ${seed}:\n${steps.join('\n')}`
        for (const [date, { startAt }] of seen) if (startAt <= now) seen.delete(date)
        const found = await rows()
        const starts = found.map((row) => row.startAt.getTime())
        expect(new Set(starts).size, `one row a start, ${trace}`).toBe(starts.length)
        const ahead = found.filter((row) => row.startAt.getTime() > now)
        expect(new Set(ahead.map((row) => row.date)).size, `one row a day, ${trace}`).toBe(
          ahead.length,
        )
        // A level only its neighbours gave it goes with its row.
        const there = new Set(found.map((row) => row.date))
        for (const row of ahead) if (row.moved) own.add(row.date)
        for (const date of seen.keys()) if (!there.has(date) && !own.has(date)) seen.delete(date)
        const mark = (await stored()).generatedThrough!.getTime()
        for (const row of ahead) {
          const startAt = row.startAt.getTime()
          if (!row.moved) expect(startAt, `past the mark, ${trace}`).toBeLessThanOrEqual(mark)
          const was = seen.get(row.date)?.level ?? 'public'
          const looser = LEVELS.indexOf(row.visibility) < LEVELS.indexOf(was)
          expect(looser && `${row.date} was ${was}, is ${row.visibility}`, trace).toBe(false)
          seen.set(row.date, { level: row.visibility, startAt })
        }
      }

      const retime = (fields: Partial<Rule>): void => {
        rule = { ...rule, ...fields }
        version += 1
        if (draw([true, false])) {
          moves.clear()
          gone.clear()
        }
      }
      /** An occurrence to change, most of them round the end of the part generated so far. */
      const drawDate = (): string => {
        const ahead = upcoming()
        const far = ahead.slice(-FAR_DATES)
        return draw(draw([ahead, far, far]))
      }
      type Changes = Readonly<Record<string, () => Promise<unknown>>>
      const DELETIONS: Changes = {
        delete: async () => {
          const date = moves.size > 0 && draw([true, false]) ? draw([...moves.keys()]) : drawDate()
          gone.add(date)
          if (draw([true, false])) moves.delete(date)
        },
        restore: async () => {
          if (gone.size > 0) gone.delete(draw([...gone]))
        },
      }
      const CHANGES: Changes = {
        ...(deletes ? DELETIONS : {}),
        move: async () => void moves.set(drawDate(), draw([1, 2])),
        'put back': async () => {
          if (moves.size > 0) moves.delete(draw([...moves.keys()]))
        },
        hour: async () => retime({ startMinutes: draw(STARTS) }),
        zone: async () => retime({ timeZone: draw(ZONES) }),
        length: async () => retime({ minutes: draw(LENGTHS) }),
        level: async () => {
          const ahead = (await rows())
            .filter((row) => row.startAt.getTime() > now)
            .sort((a, b) => a.startAt.getTime() - b.startAt.getTime())
          const moved = ahead.filter((each) => each.moved)
          const row = draw(moved.length > 0 ? draw([ahead, moved, moved]) : ahead)
          const level = draw(LEVELS)
          steps.push(`  ${row.date} is made ${level}`)
          await run(async () => updateEventFor(OWNER, { id: row.id, visibility: level }))
          seen.set(row.date, { level, startAt: row.startAt.getTime() })
          own.add(row.date)
        },
      }
      const say = (what: string): void => {
        const at = new Date(now).toISOString()
        const text = `${rule.startMinutes / MINUTES_PER_HOUR}h ${rule.minutes}m ${rule.timeZone}`
        const [moved, deleted] = [[...moves.keys()], [...gone]].map((d) => d.join(' ') || 'none')
        steps.push(`${at} ${what}: ${text}, moved ${moved}, deleted ${deleted}`)
      }
      const read = async (): Promise<void> => {
        state()
        await run(sync)
        readZone = rule.timeZone
        readGone()
        say('sync')
        const back = (await rows()).filter((row) => gone.has(row.date) && +row.startAt > now)
        expect(back, `deleted ones stay so, seed ${seed}:\n${steps.join('\n')}`).toEqual([])
      }

      await read()
      await db.update(eventSeries).set({ visibility: 'public' })
      await db.update(events).set({ visibility: 'public' })
      for (let step = 0; step < STEPS; step += 1) {
        await check()
        const count = draw(Array.from({ length: CHANGES_PER_STEP }, (_, i) => i + 1))
        for (let i = 0; i < count; i += 1) {
          const change = draw(Object.keys(CHANGES))
          await CHANGES[change]!()
          say(change)
        }
        if (draw([true, false])) {
          now +=
            draw([1, DAYS_PER_WEEK, 2 * DAYS_PER_WEEK]) * MS_PER_DAY + draw([0, 5]) * MS_PER_HOUR
          await run(() => generateEvents(OWNER))
          say('sweep')
          await check()
        }
        await read()
      }
      await check()

      // Nothing is lost either: every occurrence of the next weeks is there.
      await run(() => generateEvents(OWNER))
      await read()
      await check()
      const there = new Set((await rows()).map((row) => row.date))
      const horizon = now + HORIZON_WEEKS * DAYS_PER_WEEK * MS_PER_DAY
      const missing = dates.filter((date) => {
        const slot = startOn(rule, date).getTime()
        return slot > now + MS_PER_DAY && slot < horizon && !there.has(date) && !gone.has(date)
      })
      expect(missing, `seed ${seed}:\n${steps.join('\n')}`).toEqual([])
    },
  )
})
