// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

interface Call {
  readonly sql: string
  readonly params: unknown[]
}

const BATCH = '-- batch'
const proxy = vi.hoisted(() => ({
  calls: [] as { sql: string; params: unknown[] }[],
  respond: (() => []) as (call: { sql: string; params: unknown[] }) => unknown[][],
}))
vi.mock('server-only', () => ({}))
vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  const db = drizzle(async (sql: string, params: unknown[]) => {
    const call = { sql, params }
    proxy.calls.push(call)
    return { rows: proxy.respond(call) }
  })
  const batch = async (queries: readonly PromiseLike<unknown>[]): Promise<unknown[]> => {
    proxy.calls.push({ sql: BATCH, params: [] })
    const results: unknown[] = []
    for (const query of queries) results.push(await query)
    return results
  }
  return { db: Object.assign(db, { batch }) }
})

import { eq, getTableColumns, sql } from 'drizzle-orm'
import { events, eventSeries, sessionSharingChoices } from '@/db/schema'
import {
  keepPrivateOffers,
  openedSharing,
  saveSessionsFor,
  sendsOpening,
  type SentSharing,
} from '@/server/core/sharing-choices'
import { RDATE_ETAG } from '@/server/google-import/plan'

const USER = 'user-a'
const SERIES = '11111111-1111-4111-8111-aaaaaaaaaaaa'
const EVENT = '22222222-2222-4222-8222-bbbbbbbbbbbb'
const OTHER = '33333333-3333-4333-8333-cccccccccccc'
const CHOICE = '44444444-4444-4444-8444-dddddddddddd'
const NOW = new Date('2027-01-05T12:00:00.000Z')
/** Tuesdays at 14:00 UTC. */
const START = '2027-01-12T14:00:00.000Z'
const LATER = '2027-01-19T14:00:00.000Z'
const VERSION = '7001'

const note = (shared: boolean, id = 'n1') => ({ id, kind: 'note', text: 'Towel', shared })

const columnsOf = (table: Parameters<typeof getTableColumns>[0], values: object): unknown[] =>
  Object.keys(getTableColumns(table)).map((key) => (values as Record<string, unknown>)[key] ?? null)

const seriesRow = (values: object = {}): unknown[] =>
  columnsOf(eventSeries, {
    id: SERIES,
    userId: USER,
    title: 'Swim',
    freq: 'WEEKLY',
    weekdays: [2],
    startMinutes: 14 * 60,
    durationMin: 60,
    timeZone: 'UTC',
    slots: [],
    dayVariants: [],
    details: [],
    visibility: 'public',
    locationVisible: true,
    descriptionVisible: true,
    generatedThrough: '2027-02-02T00:00:00.000Z',
    ...values,
  })

const choiceRow = (values: object = {}): unknown[] => [
  ...columnsOf(sessionSharingChoices, {
    id: CHOICE,
    userId: USER,
    seriesId: SERIES,
    originalStartAt: START,
    timeZone: 'UTC',
    seriesSlot: 0,
    onRule: true,
    visibility: 'private',
    locationHidden: false,
    descriptionHidden: false,
    hiddenBlockIds: [],
    heldDates: [],
    createdAt: START,
    updatedAt: START,
    ...values,
  }),
  VERSION,
]

interface Session {
  readonly id?: string
  readonly startAt?: string
  readonly etag?: string | null
  readonly original?: string | null
  readonly reached?: boolean
  readonly now?: readonly [string, boolean, boolean, unknown]
  readonly next?: readonly [string, boolean, boolean, unknown]
}

const OPEN = ['public', true, true, []] as const

function session({
  id = EVENT,
  startAt = START,
  etag = null,
  original = null,
  reached = true,
  now = OPEN,
  next = now,
}: Session = {}): unknown[] {
  return [id, SERIES, startAt, null, 0, original, etag, reached, ...now, ...next]
}

interface Stored {
  readonly series?: unknown[][]
  readonly choices?: unknown[][]
  readonly sessions?: unknown[][]
}

function stored({ series = [seriesRow()], choices = [], sessions = [session()] }: Stored): void {
  proxy.respond = ({ sql: text }) => {
    if (!text.startsWith('select')) return []
    if (text.includes(' from "event_series"')) return series
    if (text.includes(' from "session_sharing_choices"')) return choices
    return sessions
  }
}

const save = (sent: SentSharing | null, ids = [EVENT]) =>
  saveSessionsFor(USER, { ids, set: { title: 'New' }, where: eq(events.userId, USER), sent }, NOW)

const texts = (): string[] => proxy.calls.map((call) => call.sql)
const recorded = (): Call | undefined => proxy.calls.find((call) => call.sql.startsWith('with'))

/** The choices the save's statement stores, read back from what it binds. */
function kept(): Record<string, unknown>[] {
  const lists = recorded()!.params.filter(
    (param): param is string => typeof param === 'string' && param.startsWith('['),
  )
  return JSON.parse(lists[0]!)
}

beforeEach(() => {
  vi.resetAllMocks()
  proxy.calls = []
  proxy.respond = () => []
})

describe('saveSessionsFor', () => {
  it.each([
    ['no session of a series', null],
    ['no sharing part', {}],
    ['details with no Shared changed', { details: [note(false)] }],
    ['a changed block it does not send', { details: [], detailsSharedChanged: ['n1'] }],
  ])('runs the save alone, with no read, for %s', async (_, sent) => {
    await save(sent)

    expect(texts()).toHaveLength(1)
    expect(texts()[0]).toMatch(/^update "events" set "title"/)
  })

  it('runs the save alone when no series was imported, is linked to Google or has choices stored', async () => {
    stored({ series: [] })

    await save({ visibility: 'private' })

    expect(texts()).toHaveLength(2)
    expect(texts()[0]).toMatch(/^select .* from "event_series" where .*"kind" = /)
    expect(texts()[0]).not.toContain('"state"')
    expect(texts()[0]).toMatch(/ or exists \(select .* from "session_sharing_choices"/)
    expect(texts()[0]).toContain('("event_series"."was_imported" = $')
    expect(texts()[1]).toMatch(/^update "events"/)
  })

  it('stamps the series, then stores the choice from the rows the save wrote', async () => {
    stored({})

    await save({
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: false,
      details: [note(false), note(false, 'n2')],
      detailsSharedChanged: ['n1'],
    })

    const at = texts().indexOf(BATCH)
    expect(texts()[at + 1]).toMatch(/^update "event_series" set "updated_at" = greatest/)
    expect(texts()[at + 2]).toMatch(/^with "saved" as \(update "events" set/)
    expect(texts()).toHaveLength(at + 3)
    expect(kept()).toEqual([
      {
        id: expect.any(String),
        seriesId: SERIES,
        originalStartAt: START,
        seriesSlot: 0,
        timeZone: 'UTC',
        onRule: true,
        visibility: 'busy',
        locationHidden: true,
        descriptionHidden: true,
        hiddenBlockIds: ['n1'],
        heldDates: [],
      },
    ])
    expect(recorded()!.params).toEqual(expect.arrayContaining([EVENT, SERIES, USER, 1]))
  })

  it('marks the series as imported with the choice, and no other column of it', async () => {
    stored({})

    await save({ visibility: 'private' })

    expect(recorded()!.sql).toMatch(
      /"marked" as \(update "event_series" set "was_imported" = \$\d+ where \("event_series"\."user_id" = \$\d+ and "event_series"\."id" in \(\$\d+\) and "event_series"\."was_imported" = \$\d+ and \(select count\(\*\) from "saved"/,
    )
  })

  it('stores an added date off the rule, in UTC for a series with no zone', async () => {
    stored({
      series: [seriesRow({ timeZone: null })],
      sessions: [session({ startAt: LATER, original: LATER, etag: RDATE_ETAG })],
    })

    await save({ visibility: 'private' })

    expect(kept()).toMatchObject([{ originalStartAt: LATER, onRule: false, timeZone: 'UTC' }])
  })

  it('joins the parts already chosen, and no longer holds its own date', async () => {
    const heldDates = [{ startAt: START }, { startAt: LATER }]
    stored({ choices: [choiceRow({ hiddenBlockIds: ['n9'], locationHidden: true, heldDates })] })

    await save({ details: [note(false)], detailsSharedChanged: ['n1'] })

    expect(kept()).toMatchObject([
      {
        id: CHOICE,
        visibility: 'private',
        locationHidden: true,
        descriptionHidden: false,
        hiddenBlockIds: ['n9', 'n1'],
        heldDates: [{ startAt: LATER }],
      },
    ])
    expect(recorded()!.params).toContain(JSON.stringify({ [CHOICE]: VERSION }))
  })

  it('keeps where its session last stood, at its own start in another zone too', async () => {
    const last = { startAt: START, timeZone: 'Asia/Tokyo', base: null, moved: true }
    stored({ choices: [choiceRow({ heldDates: [{ startAt: START }, last] })] })

    await save({ locationVisible: false })

    expect(kept()).toMatchObject([{ id: CHOICE, locationHidden: true, heldDates: [last] }])
  })

  it('stores a choice anew over one it removes from the same place', async () => {
    stored({ choices: [choiceRow()] })

    await save({ visibility: 'public', locationVisible: false })

    expect(kept()).toMatchObject([{ visibility: null, locationHidden: true }])
    expect(recorded()!.params).not.toContain(CHOICE)
  })

  it('stores a choice for the other session held when one of two is shared again', async () => {
    const wednesday = '2027-01-13T14:00:00.000Z'
    const next = '2027-01-20T14:00:00.000Z'
    stored({
      series: [seriesRow({ weekdays: [3] })],
      choices: [
        choiceRow({
          originalStartAt: '2027-01-16T14:00:00.000Z',
          heldDates: [wednesday, next].map((startAt) => ({ startAt, timeZone: 'UTC', base: null })),
        }),
      ],
      sessions: [
        session({ id: OTHER, startAt: wednesday, reached: false }),
        session({ startAt: next }),
      ],
    })

    await save({ visibility: 'public' })

    expect(kept()).toMatchObject([
      { id: expect.any(String), originalStartAt: wednesday, visibility: 'private' },
    ])
    expect(recorded()!.params).toContain(CHOICE)
  })

  it('removes a choice with nothing left', async () => {
    stored({ choices: [choiceRow()] })

    await save({ visibility: 'public' })

    expect(kept()).toEqual([])
    expect(recorded()!.params).toContain(CHOICE)
  })

  it('writes nothing about choices when sharing again finds none', async () => {
    stored({})

    await save({ visibility: 'public' })

    expect(texts().at(-1)).toMatch(/^update "events"/)
    expect(texts()).not.toContain(BATCH)
  })
})

describe('openedSharing', () => {
  const opening = (named?: SentSharing) =>
    openedSharing(
      USER,
      {
        seriesId: SERIES,
        set: {
          visibility: 'public',
          locationVisible: true,
          details: [],
          descriptionVisible: sql`true`,
        },
        rows: eq(events.fixed, false),
        ...(named && { named: { eventId: EVENT, sent: named } }),
      },
      NOW,
    )

  it('reads the choices alone when there are none', async () => {
    stored({})

    expect(await opening()).toBeNull()

    expect(texts()).toHaveLength(1)
  })

  it('answers null for a series not linked to Google', async () => {
    stored({ choices: [choiceRow()], series: [] })

    expect(await opening()).toBeNull()
  })

  it('removes the choice of a session it opens, and of no other', async () => {
    const closed = ['private', true, true, []] as const
    stored({
      choices: [choiceRow()],
      sessions: [
        session({ now: closed, next: OPEN }),
        session({ id: OTHER, startAt: LATER, reached: false, now: closed, next: OPEN }),
      ],
    })

    expect(await opening()).toEqual({
      userId: USER,
      seriesIds: [SERIES],
      eventIds: [EVENT],
      kept: [],
      gone: [CHOICE],
      versions: { [CHOICE]: VERSION },
    })
  })

  it.each([
    ['a place', { locationHidden: true }, [false, true, []], [true, true, []]],
    ['a description', { descriptionHidden: true }, [true, false, []], [true, true, []]],
    [
      'a block',
      { hiddenBlockIds: ['n1'] },
      [true, true, [note(false)]],
      [true, true, [note(true)]],
    ],
  ])('removes a choice on %s it opens', async (_, parts, now, next) => {
    stored({
      choices: [choiceRow({ visibility: null, ...parts })],
      sessions: [
        session({
          now: ['public', ...now] as unknown as Session['now'],
          next: ['public', ...next] as unknown as Session['next'],
        }),
      ],
    })

    expect(await opening()).toMatchObject({ gone: [CHOICE], kept: [] })
  })

  it('answers null when a session it reaches opens no part', async () => {
    stored({ choices: [choiceRow()] })

    expect(await opening()).toBeNull()
  })

  it('takes every part sent for the session the save names', async () => {
    stored({ choices: [choiceRow()] })

    expect(await opening({ visibility: 'public' })).toMatchObject({ gone: [CHOICE] })
  })
})

describe('sendsOpening', () => {
  it.each<readonly [SentSharing, boolean]>([
    [{}, false],
    [{ visibility: 'private', locationVisible: false, descriptionVisible: false }, false],
    [{ details: [note(false)], detailsSharedChanged: ['n1'] }, false],
    [{ visibility: 'busy' }, true],
    [{ locationVisible: true }, true],
    [{ descriptionVisible: true }, true],
    [{ details: [note(true)], detailsSharedChanged: ['n1'] }, true],
  ])('%j: %s', (sent, opens) => {
    expect(sendsOpening(sent)).toBe(opens)
  })
})

describe('keepPrivateOffers', () => {
  /** A candidate as its read returns it: a private session of a series that was moved. */
  const moved = (startAt = START, id = EVENT): unknown[] => [
    id,
    SERIES,
    '2027-01-12T16:00:00.000Z',
    startAt,
    0,
    null,
    null,
  ]
  const offers = async (): Promise<string[]> => [...(await keepPrivateOffers(USER))]

  it('reads once when no private session of a series was moved', async () => {
    stored({ sessions: [] })

    expect(await offers()).toEqual([])
    expect(texts()).toHaveLength(1)
    expect(proxy.calls[0]!.params).toEqual(expect.arrayContaining([USER, 'private', RDATE_ETAG]))
  })

  it('offers nothing in a series whose choices are not recorded', async () => {
    stored({ series: [], sessions: [moved()] })

    expect(await offers()).toEqual([])
  })

  it('offers a session with no choice', async () => {
    stored({ sessions: [moved()] })

    expect(await offers()).toEqual([EVENT])
  })

  it('leaves out the session a level is chosen for, and only that one', async () => {
    stored({ choices: [choiceRow()], sessions: [moved(), moved(LATER, OTHER)] })

    expect(await offers()).toEqual([OTHER])
  })

  it('offers a session whose choice names no level', async () => {
    stored({
      choices: [choiceRow({ visibility: null, locationHidden: true })],
      sessions: [moved()],
    })

    expect(await offers()).toEqual([EVENT])
  })
})
