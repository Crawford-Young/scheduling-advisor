import { beforeEach, describe, expect, it, vi } from 'vitest'

// Migration 0072 on a real Postgres (cybond-specs#91): where a session and its
// series came from. It runs the file's own statements over each kind of row
// stored before it, then those of migration 0073: the same fills once more, for
// the rows written between the two.

vi.mock('server-only', () => ({}))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  seriesMerges,
  users,
} from '@/db/schema'
import { resetDatabase } from '../e2e/support/database'
import { migrationStatements, migrationText, runStatements } from './support/migrations'

const STATEMENTS = migrationStatements('0072_import_origin')
/** The two statements that add the columns; each one after them is a fill. */
const COLUMN_STATEMENTS = 2
const FILLS = migrationStatements('0073_import_origin_refill')
/** Where the text the two files share begins. */
const SHARED_FROM = '-- A key is Google'

const OWNER = '72000000-0000-4000-8000-000000000001'
const OTHER = '72000000-0000-4000-8000-000000000002'
const CALENDAR = 'origin@example.test'
const NEW_YORK = 'America/New_York'
const TOKYO = 'Asia/Tokyo'
const HOUR_MS = 60 * 60 * 1000
/** Longer than the migration waits for a lock. */
const BLOCKING_SECONDS = 8
const LOCK_NOT_AVAILABLE = '55P03'
const UNMARKED = { import_keys: null, import_day: null }

type Row = Record<string, unknown>

/** A weekly series on New York's Mondays at 22:30, a time already on Tuesday in UTC. */
async function series(
  title: string,
  values: Partial<typeof eventSeries.$inferInsert> = {},
): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title,
      freq: 'weekly',
      weekdays: [1],
      startMinutes: 22 * 60 + 30,
      durationMin: 60,
      timeZone: NEW_YORK,
      ...values,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

async function session(
  title: string,
  startAt: string,
  values: Partial<typeof events.$inferInsert> = {},
): Promise<string> {
  const start = new Date(startAt)
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      title,
      startAt: start,
      endAt: new Date(start.getTime() + HOUR_MS),
      ...values,
    })
    .returning({ id: events.id })
  return row!.id
}

async function link(
  googleEventId: string,
  kind: typeof googleEventLinks.$inferInsert.kind,
  values: Partial<typeof googleEventLinks.$inferInsert> = {},
): Promise<void> {
  await db
    .insert(googleEventLinks)
    .values({ userId: OWNER, calendarId: CALENDAR, googleEventId, kind, etag: '"1"', ...values })
}

const child = (master: string, originalStartAt: string) => ({
  recurringEventId: master,
  originalStartAt: new Date(originalStartAt),
})

async function rowsOf(table: 'events' | 'event_series'): Promise<Row[]> {
  // `xmin` changes whenever a statement writes the row, even with the same values.
  return (
    await db.execute(
      sql.raw(`SELECT t.*, t.import_day::text AS import_day, t.xmin::text AS written
        FROM (SELECT *, ${table === 'events' ? 'xmin' : 'NULL::date AS import_day, xmin'}
          FROM ${table}) t ORDER BY title, id`),
    )
  ).rows as Row[]
}

const stored = async (): Promise<{ events: Row[]; series: Row[] }> => ({
  events: await rowsOf('events'),
  series: await rowsOf('event_series'),
})

const without = (rows: readonly Row[], names: readonly string[]): Row[] =>
  rows.map((row) =>
    Object.fromEntries(Object.entries(row).filter(([name]) => !names.includes(name))),
  )

const NEW_COLUMNS = ['import_keys', 'import_day', 'import_from', 'import_skips', 'xmin', 'written']

async function dropColumns(): Promise<void> {
  await db.execute(sql`ALTER TABLE events DROP COLUMN import_keys, DROP COLUMN import_day`)
  await db.execute(sql`ALTER TABLE event_series DROP COLUMN import_from, DROP COLUMN import_skips`)
}

beforeEach(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'owner-72@example.test' },
    { id: OTHER, email: 'other-72@example.test' },
  ])
  await db.insert(googleImportCalendars).values(
    [OWNER, OTHER].map((userId) => ({
      userId,
      calendarId: CALENDAR,
      summary: 'Me',
      accessRole: 'owner' as const,
      timeZone: TOKYO,
    })),
  )
})

/** What each session gets, by its title: the Google series it stands for, and the day. */
const SESSIONS: Record<string, readonly [keys: string[] | null, day: string | null]> = {}
/** What each series gets, by its title. */
const SERIES: Record<string, unknown> = {}

function expectSession(title: string, keys: string[] | null, day: string | null): string {
  SESSIONS[title] = [keys, day]
  return title
}

function expectSeries(title: string, from: unknown): string {
  SERIES[title] = from
  return title
}

/** One of each kind of row the code before 0072 stored. */
async function storeOldRows(): Promise<void> {
  // A series with a master link: the day is New York's, not the calendar's or UTC's.
  const plain = await series(expectSeries('plain', [{ key: 'plain01' }]), { wasImported: true })
  await link('plain01', 'series', { seriesId: plain })
  await session(expectSession('plain, made', ['plain01'], '2027-01-04'), '2027-01-05T03:30:00Z', {
    seriesId: plain,
  })
  // Moved here by hand, and moved in Google (an override): the day it came from.
  await session(expectSession('plain, moved', ['plain01'], '2027-01-11'), '2027-01-14T17:00:00Z', {
    seriesId: plain,
    movedFromAt: new Date('2027-01-12T03:30:00Z'),
  })
  await link('plain01_20270119T033000Z', 'override', {
    ...child('plain01', '2027-01-19T03:30:00Z'),
    eventId: await session(
      expectSession('plain, override', ['plain01'], '2027-01-18'),
      '2027-01-22T03:30:00Z',
      { seriesId: plain },
    ),
  })
  // Taken out of the series: with its link, and with none left to tell.
  await link('plain01_20270126T033000Z', 'override', {
    ...child('plain01', '2027-01-26T03:30:00Z'),
    state: 'detached',
    eventId: await session(
      expectSession('taken out', ['plain01'], '2027-01-25'),
      '2027-01-27T03:30:00Z',
    ),
  })
  await session(expectSession('taken out, no link', null, null), '2027-02-02T03:30:00Z')

  // "This and following" in Google, once and twice: one key for every part.
  const parts = [
    ['part 1', 'parts01', '2027-01-04'],
    ['part 2', 'parts01_R20270201T033000', '2027-02-01'],
    ['part 3', 'parts01_R20270201T033000Z_R20270301', '2027-03-01'],
  ] as const
  for (const [title, googleId, day] of parts) {
    const part = await series(expectSeries(title, [{ key: 'parts01' }]), {
      wasImported: true,
      startMinutes: 12 * 60,
    })
    await link(googleId, 'series', { seriesId: part, state: 'detached' })
    const at = new Date(`${day}T17:00:00Z`).toISOString()
    await session(expectSession(`${title}, made`, ['parts01'], day), at, { seriesId: part })
    await link(`${googleId}_20270315T170000Z`, 'override', {
      ...child(googleId, '2027-03-15T17:00:00Z'),
      eventId: await session(
        expectSession(`${title}, override`, ['parts01'], '2027-03-15'),
        '2027-03-16T17:00:00Z',
        { seriesId: part },
      ),
    })
  }

  // Imported once, its link gone.
  const unlinked = await series(expectSeries('unlinked', []), { wasImported: true })
  await session(expectSession('unlinked, made', [], null), '2027-01-05T03:30:00Z', {
    seriesId: unlinked,
  })
  // The same, with a one-off event of the person listed under it.
  const added = await series(expectSeries('with an added event', []), { wasImported: true })
  await session(expectSession('with an added event, made', [], null), '2027-01-05T03:30:00Z', {
    seriesId: added,
  })
  await session(expectSession('the added event', null, null), '2027-01-06T03:30:00Z')
  await db.insert(seriesMerges).values({
    id: '72000000-0000-4000-8000-0000000000a1',
    userId: OWNER,
    targetSeriesId: added,
    targetCreated: false,
    sources: [],
  })

  // One-off events: no series here tells the zone, and the calendar's is a guess.
  const oneOffs = [
    ['one-off', 'single01', 'single01', '2027-01-04T16:00:00Z', false],
    ['one-off, all day', 'single02', 'single02', '2027-01-04T15:00:00Z', true],
    // The later part of a series, made a single event in Google since.
    ['one-off, once a part', 'parts01_R20270401', 'parts01', '2027-01-04T16:00:00Z', false],
  ] as const
  for (const [title, googleId, key, at, allDay] of oneOffs) {
    await link(googleId, 'event', {
      eventId: await session(expectSession(title, [key], null), at, { allDay }),
    })
  }
  // A Google series Cybond cannot repeat: its instances come in one by one, and
  // nothing stored here holds its zone.
  await link('fallback01', 'fallback')
  await link('fallback01_20270105', 'instance', {
    ...child('fallback01', '2027-01-04T15:00:00Z'),
    eventId: await session(
      expectSession('instance, all day', ['fallback01'], null),
      '2027-01-04T15:00:00Z',
      { allDay: true },
    ),
  })
  await link('fallback01_20270112T033000Z', 'instance', {
    ...child('fallback01', '2027-01-12T03:30:00Z'),
    eventId: await session(expectSession('instance', ['fallback01'], null), '2027-01-12T03:30:00Z'),
  })
  // One left from before its series could be repeated here.
  await link('plain01_20261229T033000Z', 'instance', {
    ...child('plain01', '2026-12-29T03:30:00Z'),
    state: 'detached',
    eventId: await session(
      expectSession('instance, now a series', ['plain01'], null),
      '2026-12-29T03:30:00Z',
    ),
  })
  // Moved in Google, its series' link gone: nothing tells the zone either.
  await link('lost01_20270112T033000Z', 'override', {
    ...child('lost01', '2027-01-12T03:30:00Z'),
    eventId: await session(
      expectSession('override, no series link', ['lost01'], null),
      '2027-01-13T03:30:00Z',
    ),
  })

  // "All in series" moves since Google last wrote the series. The sessions that
  // had begun by then stayed where Google had them.
  const past = await series(expectSeries('past midnight', [{ key: 'past01' }]), {
    startMinutes: 60,
    weekdays: [2],
    importOffsetMin: 180,
  })
  await link('past01', 'series', { seriesId: past })
  await session(expectSession('past midnight, moved', ['past01'], '2027-01-11'), at(12, '06:00'), {
    seriesId: past,
  })
  await session(expectSession('past midnight, stayed', ['past01'], '2027-01-04'), at(5, '03:00'), {
    seriesId: past,
  })
  const back = await series(expectSeries('back past midnight', [{ key: 'back01' }]), {
    startMinutes: 23 * 60,
    importOffsetMin: -180,
  })
  await link('back01', 'series', { seriesId: back })
  await session(expectSession('back, moved', ['back01'], '2027-01-12'), at(12, '04:00'), {
    seriesId: back,
  })
  const nextDay = await series(expectSeries('a day later', [{ key: 'day01' }]), {
    startMinutes: 9 * 60,
    weekdays: [2],
    importOffsetMin: 24 * 60,
  })
  await link('day01', 'series', { seriesId: nextDay })
  await session(expectSession('a day later, moved', ['day01'], '2027-01-11'), at(12, '14:00'), {
    seriesId: nextDay,
  })
  await session(expectSession('a day later, stayed', ['day01'], '2027-01-04'), at(4, '14:00'), {
    seriesId: nextDay,
  })
  const sameDay = await series(expectSeries('later that day', [{ key: 'same01' }]), {
    startMinutes: 19 * 60,
    importOffsetMin: 600,
  })
  await link('same01', 'series', { seriesId: sameDay })
  await session(expectSession('later that day, stayed', ['same01'], '2027-01-04'), at(4, '14:00'), {
    seriesId: sameDay,
  })
  await session(expectSession('later that day, moved', ['same01'], '2027-01-11'), at(12, '00:00'), {
    seriesId: sameDay,
  })

  // A day the row doesn't settle stays open: the session gets its series alone.
  const daily = await series(expectSeries('daily, a day later', [{ key: 'daily01' }]), {
    freq: 'daily',
    weekdays: null,
    startMinutes: 9 * 60,
    importOffsetMin: 24 * 60,
  })
  await link('daily01', 'series', { seriesId: daily })
  await session(expectSession('daily, a day later, made', ['daily01'], null), at(12, '14:00'), {
    seriesId: daily,
  })
  const both = await series(expectSeries('two days, a day later', [{ key: 'both01' }]), {
    weekdays: [1, 2],
    startMinutes: 9 * 60,
    importOffsetMin: 24 * 60,
  })
  await link('both01', 'series', { seriesId: both })
  await session(expectSession('two days, settled', ['both01'], '2027-01-11'), at(12, '14:00'), {
    seriesId: both,
  })
  await session(expectSession('two days, unsettled', ['both01'], null), at(11, '14:00'), {
    seriesId: both,
  })
  const edited = await series(expectSeries('moved, then a new rule', [{ key: 'edited01' }]), {
    startMinutes: 180,
    importOffsetMin: 180,
    weekdays: [2],
    startsAt: new Date(at(5, '06:00')),
  })
  await link('edited01', 'series', { seriesId: edited })
  await session(expectSession('moved, then a new rule', ['edited01'], null), at(12, '08:00'), {
    seriesId: edited,
  })
  // Moved by hand before the start it came from was kept.
  await session(expectSession('plain, moved long ago', ['plain01'], null), at(14, '17:00'), {
    seriesId: plain,
  })
  await session(expectSession('plain, on another day', ['plain01'], null), at(15, '03:30'), {
    seriesId: plain,
  })

  // No zone means UTC, for the series and for its overrides alike.
  const noZone = await series(expectSeries('no zone', [{ key: 'nozone01' }]), {
    timeZone: null,
    startMinutes: 23 * 60 + 30,
  })
  await link('nozone01', 'series', { seriesId: noZone })
  await session(expectSession('no zone, made', ['nozone01'], '2027-01-04'), at(4, '23:30'), {
    seriesId: noZone,
  })
  await link('nozone01_20270111T233000Z', 'override', {
    ...child('nozone01', at(11, '23:30')),
    eventId: await session(
      expectSession('no zone, override', ['nozone01'], '2027-01-11'),
      at(13, '23:30'),
      { seriesId: noZone },
    ),
  })
  // A zone Postgres does not know fails no fill: the day stays open.
  const oddZone = await series(expectSeries('odd zone', [{ key: 'odd01' }]), {
    timeZone: 'Nowhere/Known',
  })
  await link('odd01', 'series', { seriesId: oddZone })
  await session(expectSession('odd zone, made', ['odd01'], null), at(4, '23:30'), {
    seriesId: oddZone,
  })

  // The person's own, and own rows a Google item was matched to: nothing.
  const own = await series(expectSeries('own', null))
  await session(expectSession('own, made', null, null), at(5, '03:30'), { seriesId: own })
  await session(expectSession('own one-off', null, null), at(5, '03:30'))
  await session(expectSession('own, matched', null, null), at(6, '03:30'))
  await link('matched01', 'event', { state: 'suppressed', suppression: 'match' })
  await link('matched02', 'series', { state: 'suppressed', suppression: 'match' })
  // Another person's link names no row of this one.
  await session(expectSession('named by another person', null, null), at(7, '03:30')).then(
    (eventId) => link('other01', 'event', { userId: OTHER, eventId }),
  )
  const theirs = await series(expectSeries('named by another person', null))
  await link('other02', 'series', { userId: OTHER, seriesId: theirs })

  // Series made by a merge: their sessions can be the person's own.
  for (const [title, wasImported, id] of [
    ['merged', false, '72000000-0000-4000-8000-0000000000b1'],
    ['merged, once imported', true, '72000000-0000-4000-8000-0000000000b2'],
  ] as const) {
    const target = await series(expectSeries(title, wasImported ? [] : null), { wasImported })
    await session(expectSession(`${title}, made`, null, null), at(5, '03:30'), {
      seriesId: target,
    })
    await db.insert(seriesMerges).values({
      id,
      userId: OWNER,
      targetSeriesId: target,
      targetCreated: true,
      sources: [],
    })
  }
}

/** An instant of January 2027. */
function at(day: number, time: string): string {
  return `2027-01-${String(day).padStart(2, '0')}T${time}:00Z`
}

const sessionMarks = (rows: readonly Row[]): unknown =>
  Object.fromEntries(rows.map((row) => [row.title, [row.import_keys, row.import_day]]))
const seriesMarks = (rows: readonly Row[]): unknown =>
  Object.fromEntries(rows.map((row) => [row.title, row.import_from]))

describe('migration 0073', () => {
  it('repeats the fills of 0072 word for word, and nothing else', () => {
    const [first, second] = ['0072_import_origin', '0073_import_origin_refill'].map((tag) => {
      const text = migrationText(tag)
      return text.slice(text.indexOf(SHARED_FROM))
    })
    expect(second).toBe(first)
    expect(FILLS).toHaveLength(STATEMENTS.length - COLUMN_STATEMENTS)
    expect(migrationText('0073_import_origin_refill')).not.toMatch(
      /\b(ALTER|CREATE|DROP|DELETE|TRUNCATE|INSERT)\b/,
    )
  })
})

describe('migration 0072', () => {
  it('marks each kind of stored row, changes nothing else, and writes nothing the second time', async () => {
    await storeOldRows()
    const before = await stored()
    await dropColumns()

    await runStatements(STATEMENTS)

    const first = await stored()
    expect(sessionMarks(first.events)).toEqual(SESSIONS)
    expect(seriesMarks(first.series)).toEqual(SERIES)
    expect(first.series.every((row) => row.import_skips === null)).toBe(true)
    expect(without(first.events, NEW_COLUMNS)).toEqual(without(before.events, NEW_COLUMNS))
    expect(without(first.series, NEW_COLUMNS)).toEqual(without(before.series, NEW_COLUMNS))

    await runStatements(FILLS)
    expect(await stored()).toEqual(first)
    await runStatements(STATEMENTS)
    expect(await stored()).toEqual(first)
  })

  it('leaves the marks the new code wrote as they are', async () => {
    const seriesId = await series('marked', {
      wasImported: true,
      importFrom: [{ key: 'kept01', slot: 1, weekdays: [1], shift: 1 }],
      importSkips: ['2027-01-04 kept01'],
    })
    await link('new01', 'series', { seriesId })
    await session('marked, made', at(5, '03:30'), {
      seriesId,
      importKeys: ['kept01', 'kept02'],
      importDay: '2027-01-02',
    })
    const eventId = await session('no known event', at(6, '03:30'), { importKeys: [] })
    await link('new02', 'event', { eventId })
    const before = await stored()

    await runStatements(STATEMENTS)

    expect(await stored()).toEqual(before)
    // The app reads them back as it wrote them.
    const [event] = await db.select().from(events).where(eq(events.seriesId, seriesId))
    expect(event).toMatchObject({ importKeys: ['kept01', 'kept02'], importDay: '2027-01-02' })
    const [kept] = await db.select().from(eventSeries)
    expect(kept).toMatchObject({
      importFrom: [{ key: 'kept01', slot: 1, weekdays: [1], shift: 1 }],
      importSkips: ['2027-01-04 kept01'],
    })
  })

  it('fills the rows the old code writes between the two runs', async () => {
    const seriesId = await series('plain', { wasImported: true })
    await link('plain01', 'series', { seriesId })
    await runStatements(STATEMENTS)
    // Named column by column, as code that knows none of the new ones does.
    await db.execute(sql`
      INSERT INTO events (user_id, series_id, title, start_at)
      VALUES (${OWNER}, ${seriesId}, 'late', '2027-01-05T03:30:00Z')`)
    await db.execute(sql`
      INSERT INTO event_series (user_id, title, freq, start_minutes, duration_min, was_imported)
      VALUES (${OWNER}, 'late', 'daily', 0, 60, true)`)
    const late = async () => {
      const { events: made, series: all } = await stored()
      const { import_from, import_skips } = all.find((row) => row.title === 'late')!
      return [made[0], { import_from, import_skips }]
    }
    expect(await late()).toMatchObject([UNMARKED, { import_from: null, import_skips: null }])

    await runStatements(FILLS)

    expect(await late()).toMatchObject([
      { import_keys: ['plain01'], import_day: '2027-01-04' },
      { import_from: [], import_skips: null },
    ])
  })

  it('leaves no function, table or type behind', async () => {
    const made = async (): Promise<unknown> =>
      (
        await db.execute(sql`
          SELECT (SELECT count(*)::int FROM pg_proc) AS functions,
            (SELECT count(*)::int FROM pg_class) AS relations,
            (SELECT count(*)::int FROM pg_type) AS types`)
      ).rows
    const before = await made()
    await runStatements(STATEMENTS)
    expect(await made()).toEqual(before)
  })

  it('gives up on a lock it cannot get, in each statement, and changes nothing', async () => {
    const seriesId = await series('plain', { wasImported: true })
    await link('plain01', 'series', { seriesId })
    await series('unlinked', { wasImported: true })
    await session('plain, made', at(5, '03:30'), { seriesId })
    await link('single01', 'event', { eventId: await session('one-off', at(5, '03:30')) })
    // Fill D needs a series that is marked already.
    await series('marked', { importFrom: [] }).then((id) =>
      session('marked, made', at(5, '03:30'), { seriesId: id }),
    )
    const before = await stored()
    const blocker = db.batch([
      db.execute(sql`LOCK TABLE events, event_series IN SHARE ROW EXCLUSIVE MODE`),
      db.execute(sql.raw(`SELECT pg_sleep(${BLOCKING_SECONDS})`)),
    ])
    await expect
      .poll(async () => {
        const { rows } = await db.execute(
          sql`SELECT 1 FROM pg_stat_activity WHERE wait_event = 'PgSleep'`,
        )
        return rows.length
      })
      .toBe(1)

    const refused = await Promise.all(
      STATEMENTS.map((statement) =>
        runStatements([statement]).then(
          () => 'ran',
          (error: { cause?: { code?: string } }) => error.cause?.code,
        ),
      ),
    )
    expect(refused).toEqual(STATEMENTS.map(() => LOCK_NOT_AVAILABLE))
    await blocker
    expect(await stored()).toEqual(before)
  })
})
