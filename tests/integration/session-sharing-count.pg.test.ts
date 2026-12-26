import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { neon } from '@neondatabase/serverless'
import { sql } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// scripts/db/session-sharing-count.mjs on a real Postgres: what it counts, that
// it runs in a read-only transaction or not at all, and what it prints.

vi.mock('server-only', () => ({}))

import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { DESELECTED_ETAG, type GoogleLinkKind } from '@/lib/google-import'
import { RDATE_ETAG } from '@/server/google-import/plan'
import { STATEMENTS } from '../../scripts/db/session-sharing-count-query.mjs'
import { resetDatabase } from '../e2e/support/database'
import { note } from './series-sharing-fixture'

type EventInsert = (typeof events)['$inferInsert']
type SeriesInsert = (typeof eventSeries)['$inferInsert']
type LinkInsert = (typeof googleEventLinks)['$inferInsert']

const HOUR_MS = 3_600_000
const FAILED = 'Failed: nothing was counted.\n'
const CALENDAR = 'calendar@example.test'

const ana = '5d000000-0000-4000-8000-000000000001'
const ben = '5d000000-0000-4000-8000-000000000002'

const query = neon(process.env.DATABASE_URL!)

const SORTS = ['ordinary', 'extraDate', 'deselected', 'textOnly', 'moved'] as const
const NONE: Record<string, number> = Object.fromEntries([
  ...SORTS.flatMap((sort) =>
    ['Default', 'Other'].flatMap((state) => [
      [`${sort}${state}Sessions`, 0],
      [`${sort}${state}Series`, 0],
    ]),
  ),
  ['people', 0],
])

/** The counts with `sessions` sessions in `series` series in one group, one person's. */
function one(group: string, sessions = 1, series = 1): Record<string, number> {
  return { ...NONE, [`${group}Sessions`]: sessions, [`${group}Series`]: series, people: 1 }
}

let linkNumber = 0

/** Noon UTC, 36 to 60 hours on: the same weekday in every zone less than 12 hours from UTC. */
function noon(): Date {
  const at = new Date(soon(48))
  at.setUTCHours(12, 0, 0, 0)
  return at
}

function soon(hours = 24): Date {
  return new Date(Date.now() + hours * HOUR_MS)
}

async function addLink(
  kind: GoogleLinkKind,
  values: Partial<LinkInsert> = {},
  userId = ana,
): Promise<void> {
  linkNumber += 1
  const child = kind === 'override' || kind === 'instance'
  await db.insert(googleEventLinks).values({
    userId,
    calendarId: CALENDAR,
    googleEventId: `item-${linkNumber}`,
    kind,
    etag: '"1"',
    ...(child ? { recurringEventId: 'master-1', originalStartAt: soon() } : {}),
    ...values,
  })
}

/** A series sharing everything with friends, unless `values` says otherwise. */
async function addSeries(
  values: Partial<SeriesInsert> = {},
  link: Partial<LinkInsert> | null = {},
): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: ana,
      title: 'Evening walk',
      freq: 'daily',
      startMinutes: 600,
      durationMin: 60,
      visibility: 'friends',
      locationVisible: true,
      descriptionVisible: true,
      ...values,
    })
    .returning({ id: eventSeries.id })
  const userId = values.userId ?? ana
  if (link) await addLink('series', { seriesId: row!.id, ...link }, userId)
  return row!.id
}

/** A session at the import default, unless `values` says otherwise. */
async function addSession(
  seriesId: string | null,
  values: Partial<EventInsert> = {},
): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({
      userId: ana,
      seriesId,
      title: 'Evening walk',
      startAt: soon(),
      endAt: soon(25),
      ...values,
    })
    .returning({ id: events.id })
  return row!.id
}

/** As the series of `addSeries`, level and switches. */
const SAME = { visibility: 'friends', locationVisible: true, descriptionVisible: true } as const

/** Stored as given: the column's type holds valid lists only. */
function stored(value: unknown): NonNullable<EventInsert['details']> {
  return sql`${JSON.stringify(value)}::jsonb` as unknown as NonNullable<EventInsert['details']>
}

/** The exact counts, before any is shown as "under 5". */
async function counts(): Promise<unknown> {
  const results = await query.transaction(
    STATEMENTS.map((text) => query.query(text)),
    { readOnly: true },
  )
  return results.at(-1)![0]
}

function run(preloads: readonly string[] = []): {
  status: number | null
  out: string
  err: string
} {
  const imports = ['../e2e/support/neon-fetch-redirect.mjs', ...preloads].flatMap((file) => [
    '--import',
    new URL(file, import.meta.url).href,
  ])
  const script = fileURLToPath(
    new URL('../../scripts/db/session-sharing-count.mjs', import.meta.url),
  )
  const { PATH, DATABASE_URL, E2E_NEON_ENDPOINT, E2E_NEON_SHIM_URL } = process.env
  const result = spawnSync(process.execPath, [...imports, script], {
    encoding: 'utf8',
    env: { PATH, DATABASE_URL, E2E_NEON_ENDPOINT, E2E_NEON_SHIM_URL, NODE_ENV: 'test' },
  })
  return { status: result.status, out: result.stdout, err: result.stderr }
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values(
    [ana, ben].map((id, index) => ({
      id,
      email: `pg-session-count-${index}@example.test`,
      name: `Person ${index}`,
      username: `pg_session_count_${index}`,
    })),
  )
})

beforeEach(async () => {
  await db.delete(events)
  await db.delete(eventSeries)
  await db.delete(googleImportCalendars)
  await db.insert(googleImportCalendars).values(
    [ana, ben].map((userId) => ({
      userId,
      calendarId: CALENDAR,
      summary: 'Walks',
      accessRole: 'owner' as const,
    })),
  )
})

describe('the sorts, at the import default and not', () => {
  const at = soon(48)
  const SORT_LINKS: readonly (readonly [string, string, Partial<LinkInsert> | null])[] = [
    ['ordinary', 'no link of its own', null],
    ['extraDate', 'an added date', { kind: 'override', etag: RDATE_ETAG, originalStartAt: at }],
    [
      'extraDate',
      'an added date since moved',
      { kind: 'override', etag: RDATE_ETAG, originalStartAt: soon(72) },
    ],
    ['extraDate', 'a single instance', { kind: 'instance', originalStartAt: at }],
    [
      'extraDate',
      'a single instance of a calendar since deselected',
      { kind: 'instance', etag: DESELECTED_ETAG, originalStartAt: at },
    ],
    [
      'deselected',
      'an override of a calendar since deselected',
      { kind: 'override', etag: DESELECTED_ETAG, originalStartAt: at },
    ],
    [
      'deselected',
      'a moved override of a calendar since deselected',
      { kind: 'override', etag: DESELECTED_ETAG, originalStartAt: soon(72) },
    ],
    ['textOnly', 'an override at its original time', { kind: 'override', originalStartAt: at }],
    ['moved', 'an override at another time', { kind: 'override', originalStartAt: soon(72) }],
  ]

  describe.each(SORT_LINKS)('%s: %s', (sort, _, link) => {
    it.each([
      ['Default', {}],
      ['Other', { visibility: 'busy' as const }],
      ['Other', { locationVisible: true }],
      ['Other', { descriptionVisible: true }],
      ['Other', { details: [note('own', true)] }],
    ])('counts it once, as %s with %o', async (state, values) => {
      const series = await addSeries()
      const eventId = await addSession(series, { startAt: at, endAt: soon(49), ...values })
      if (link) await addLink(link.kind!, { ...link, eventId })
      expect(await counts()).toEqual(one(`${sort}${state}`))
    })
  })
})

describe('each part alone', () => {
  const lists = { details: [note('n1', true), note('n2', false)] }

  it.each([
    ['its level', 'Other', { visibility: 'busy' as const }],
    ['its location', 'Other', { locationVisible: false }],
    ['its description', 'Other', { descriptionVisible: false }],
    ['a detail', 'Other', { details: [note('n1', false), note('n2', false)] }],
    ['a detail with no mark', 'Other', { details: stored([{ id: 'n1', kind: 'note' }]) }],
    ['a detail marked with text', 'Other', { details: stored([{ id: 'n1', shared: 'true' }]) }],
  ])('counts a session sharing less by %s', async (_, state, values) => {
    const series = await addSeries(lists)
    await addSession(series, { ...SAME, details: [note('n1', true)], ...values })
    expect(await counts()).toEqual(one(`ordinary${state}`))
  })

  it.each([
    ['as its series', {}],
    ['more openly by its level', { visibility: 'public' as const }],
    ['more by a detail', { details: [note('n1', true), note('n2', true)] }],
    ['without a detail its series shares', { details: [] }],
    ['with a detail of its own', { details: [note('own', false), note('n1', true)] }],
  ])('leaves out a session shared %s', async (_, values) => {
    const series = await addSeries(lists)
    await addSession(series, { ...SAME, details: [note('n1', true)], ...values })
    expect(await counts()).toEqual(NONE)
  })

  it('leaves out a looser switch on a series that shares neither', async () => {
    const series = await addSeries({
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
    })
    await addSession(series, { ...SAME })
    await addSession(series)
    expect(await counts()).toEqual(NONE)
  })
})

describe("a weekday's own list", () => {
  it.each([
    ['is compared for its weekday and time', 0, 0, false, 1],
    ['is not compared on another weekday', 1, 0, false, 0],
    ['is not compared at another time of day', 0, 1, false, 0],
    ['is compared instead of the series list', 0, 0, true, 0],
  ])('%s', async (_, offset, slot, replaces, sessions) => {
    const startAt = noon()
    const series = await addSeries({
      details: replaces ? [note('n1', true)] : [],
      dayVariants: [
        {
          weekday: (startAt.getUTCDay() + offset) % 7,
          ...(slot ? { slot } : {}),
          details: [note('n1', !replaces)],
        },
      ],
    })
    await addSession(series, { ...SAME, startAt, details: [note('n1', false)] })
    expect(await counts()).toEqual(sessions ? one('ordinaryOther') : NONE)
  })
})

describe("the weekday of a weekday's own list", () => {
  it("is read in the series' zone", async () => {
    // Noon in UTC is the next day at UTC+14.
    const startAt = noon()
    const series = await addSeries({
      timeZone: 'Pacific/Kiritimati',
      dayVariants: [{ weekday: (startAt.getUTCDay() + 1) % 7, details: [note('n1', true)] }],
    })
    await addSession(series, { ...SAME, startAt, details: [note('n1', false)] })
    expect(await counts()).toEqual(one('ordinaryOther'))
  })
})

describe("a weekday's own list, on a second time and with none", () => {
  it('is read for the time it names', async () => {
    const startAt = noon()
    const weekday = startAt.getUTCDay()
    const series = await addSeries({
      dayVariants: [
        { weekday, details: [note('n1', false)] },
        { weekday, slot: 1, details: [note('n1', true)] },
      ],
    })
    const session = { ...SAME, startAt, details: [note('n1', false)] }
    await addSession(series, session)
    expect(await counts()).toEqual(NONE)
    await addSession(series, { ...session, seriesSlot: 1 })
    expect(await counts()).toEqual(one('ordinaryOther'))
  })

  it('gives way to the series list when it is null', async () => {
    const startAt = noon()
    const series = await addSeries({
      details: [note('n1', true)],
      dayVariants: stored([
        { weekday: startAt.getUTCDay(), details: null },
      ]) as unknown as NonNullable<SeriesInsert['dayVariants']>,
    })
    await addSession(series, { ...SAME, startAt, details: [note('n1', false)] })
    expect(await counts()).toEqual(one('ordinaryOther'))
  })
})

describe('what is left out', () => {
  it('counts upcoming, pending sessions only', async () => {
    const series = await addSeries()
    await addSession(series, { startAt: soon(-1), endAt: soon(1) })
    await addSession(series, { status: 'completed' })
    await addSession(series, { startAt: null, endAt: null })
    await addSession(null)
    expect(await counts()).toEqual(NONE)
  })

  it('leaves out a series with no Google series link of its own person', async () => {
    await addSession(await addSeries({}, null))
    const linkedByAnother = await addSeries({}, null)
    await addLink('series', { seriesId: linkedByAnother }, ben)
    await addSession(linkedByAnother)
    const overrideOnly = await addSeries({}, null)
    const eventId = await addSession(overrideOnly)
    await addLink('override', { eventId })
    const cancelledOnly = await addSeries({}, null)
    await addSession(cancelledOnly)
    await addLink('cancelled', {
      seriesId: cancelledOnly,
      recurringEventId: 'master-1',
      originalStartAt: soon(),
    })
    expect(await counts()).toEqual(NONE)
  })

  it("leaves out a session of another person's series", async () => {
    await addSession(await addSeries(), { userId: ben })
    expect(await counts()).toEqual(NONE)
  })

  it("reads another person's link to a session as none", async () => {
    const eventId = await addSession(await addSeries())
    await addLink('override', { eventId }, ben)
    expect(await counts()).toEqual(one('ordinaryDefault'))
  })

  it('counts a series whose link is detached', async () => {
    await addSession(await addSeries({}, { state: 'detached' }))
    expect(await counts()).toEqual(one('ordinaryDefault'))
  })
})

describe('stored details that are not a list', () => {
  it.each([{ n1: true }, 'n1', 7, null])('reads a session value of %j as none', async (value) => {
    const series = await addSeries({ details: [note('n1', true)] })
    await addSession(series, { details: stored(value) })
    expect(await counts()).toEqual(one('ordinaryDefault'))
  })

  it.each([{ n1: true }, 'n1', 7, null])('reads a series value of %j as none', async (value) => {
    const series = await addSeries({ details: stored(value) })
    await addSession(series, { ...SAME, details: [note('n1', false)] })
    expect(await counts()).toEqual(NONE)
  })

  it('skips entries that are not details', async () => {
    const series = await addSeries({
      details: stored([null, 'n1', ['n1'], { id: 5, shared: true }]),
    })
    await addSession(series, { ...SAME, details: stored([7, { id: 5, shared: false }]) })
    expect(await counts()).toEqual(NONE)
  })
})

describe('series and people', () => {
  it('counts sessions, their series and each person once', async () => {
    const first = await addSeries()
    await addSession(first)
    await addSession(first)
    await addSession(first, { visibility: 'busy' })
    await addSession(await addSeries())
    await addSession(await addSeries({ userId: ben }), { userId: ben })
    expect(await counts()).toEqual({
      ...NONE,
      ordinaryDefaultSessions: 4,
      ordinaryDefaultSeries: 3,
      ordinaryOtherSessions: 1,
      ordinaryOtherSeries: 1,
      people: 2,
    })
  })
})

describe('the transaction', () => {
  const batch = (texts: readonly string[], readOnly: boolean): Promise<unknown> =>
    query.transaction(
      texts.map((text) => query.query(text)),
      { readOnly },
    )
  const RENAME = `update events set title = 'Renamed'`
  const titles = async (): Promise<string[]> =>
    (await db.select({ title: events.title }).from(events)).map((row) => row.title)

  beforeEach(async () => {
    await addSession(await addSeries())
  })

  it('counts nothing in a transaction opened writable', async () => {
    await expect(batch(STATEMENTS, true)).resolves.toBeDefined()
    // 22012: the check divides by zero, which ends the transaction before the count.
    await expect(batch(STATEMENTS, false)).rejects.toMatchObject({ code: '22012' })
  })

  it('fails, printing no count, when its own transaction opens writable', () => {
    expect(run(['./support/open-writable.mjs'])).toEqual({
      status: 1,
      out: '',
      err: `opened writable\n${FAILED}`,
    })
  })

  it('has the database refuse a write', async () => {
    // 25006: read_only_sql_transaction.
    await expect(batch([...STATEMENTS, RENAME], true)).rejects.toMatchObject({ code: '25006' })
    expect(await titles()).toEqual(['Evening walk'])
    // The same write lands in a writable one, so the refusal is the read-only transaction's.
    await batch([RENAME], false)
    expect(await titles()).toEqual(['Renamed'])
  })

  it('stops a statement after 30 seconds, for itself only', async () => {
    const results = await query.transaction(
      [...STATEMENTS, 'show statement_timeout'].map((text) => query.query(text)),
      { readOnly: true },
    )
    expect(results.at(-1)).toEqual([{ statement_timeout: '30s' }])
    expect(await query.query('show statement_timeout')).toEqual([{ statement_timeout: '0' }])
  })
})

describe('what is printed', () => {
  it('prints every group, 0, "under 5" and 5 or more, and nothing else', async () => {
    const series = await addSeries()
    for (let made = 0; made < 5; made += 1) await addSession(series)
    for (let made = 0; made < 4; made += 1) await addSession(series, { visibility: 'busy' })
    const none = (group: string): string => `${group}: sessions 0, series 0`
    expect(run()).toEqual({
      status: 0,
      err: '',
      out: [
        'Upcoming sessions of Google-linked series that share less than their series.',
        '1. No Google entry of their own, at the import default: sessions 5, series under 5',
        '2. No Google entry of their own, not at the import default: sessions under 5, series under 5',
        none('3. Extra date or single instance, at the import default'),
        none('4. Extra date or single instance, not at the import default'),
        none('5. Own Google entry, its calendar deselected at some time, at the import default'),
        none(
          '6. Own Google entry, its calendar deselected at some time, not at the import default',
        ),
        none('7. Own Google entry at the original time, at the import default'),
        none('8. Own Google entry at the original time, not at the import default'),
        none('9. Own Google entry at another time, at the import default'),
        none('10. Own Google entry at another time, not at the import default'),
        '11. People with any of 1 to 10: under 5',
        '',
      ].join('\n'),
    })
  })

  it("prints one fixed line, never the database's own words, when a statement fails", async () => {
    const series = await addSeries({
      timeZone: 'Nowhere/Made_Up',
      details: [note('n1', true)],
      dayVariants: [{ weekday: 1, title: 'Walk' }],
    })
    // As its series by level and switches, so its detail, and with it the zone, is read.
    await addSession(series, { ...SAME, details: [note('n1', false)] })
    await expect(counts()).rejects.toThrow('Nowhere/Made_Up')
    expect(run()).toEqual({ status: 1, out: '', err: FAILED })
  })
})
