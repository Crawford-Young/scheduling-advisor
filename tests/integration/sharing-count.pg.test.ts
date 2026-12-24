import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { neon } from '@neondatabase/serverless'
import { sql } from 'drizzle-orm'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// scripts/db/sharing-count.mjs on a real Postgres: what it counts, that its
// "looser" is the app's own (`loosensSharing`), that it runs in a read-only
// transaction or not at all, and that it prints its six lines and no more.

vi.mock('server-only', () => ({}))

import { db } from '@/db'
import {
  accounts,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { storedBlockShares } from '@/lib/schemas/detail-blocks'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { DEFAULT_TIME_ZONE, zonedWallClock } from '@/lib/series-generation'
import { loosensSharing } from '@/lib/sharing-strictness'
import { LOOSER_SESSIONS, STATEMENTS } from '../../scripts/db/sharing-count-query.mjs'
import { resetDatabase } from '../e2e/support/database'
import { note } from './series-sharing-fixture'

type EventInsert = (typeof events)['$inferInsert']
type SeriesInsert = (typeof eventSeries)['$inferInsert']

const HOUR_MS = 3_600_000
const INSERT_ROWS = 500
const LEVELS = ['public', 'friends', 'busy', 'private'] as const
const SWITCHES = [true, false] as const
const FAILED = 'Failed: nothing was counted.\n'

const ana = '5c000000-0000-4000-8000-000000000001'
const ben = '5c000000-0000-4000-8000-000000000002'
const cho = '5c000000-0000-4000-8000-000000000003'

const query = neon(process.env.DATABASE_URL!)

function soon(hours = 24): Date {
  return new Date(Date.now() + hours * HOUR_MS)
}

async function addSeries(values: Partial<SeriesInsert> = {}): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId: ana,
      title: 'Evening walk',
      freq: 'daily',
      startMinutes: 600,
      durationMin: 60,
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: false,
      ...values,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

/** A session one level looser than `addSeries`'s own, unless `values` says otherwise. */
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
      visibility: 'friends',
      locationVisible: false,
      descriptionVisible: false,
      ...values,
    })
    .returning({ id: events.id })
  return row!.id
}

/** The exact counts, before any is shown as "under 5". */
async function counts(): Promise<unknown> {
  const results = await query.transaction(
    STATEMENTS.map((text) => query.query(text)),
    { readOnly: true },
  )
  return results.at(-1)![0]
}

async function looserIds(): Promise<string[]> {
  return (await query.query(LOOSER_SESSIONS)).map((row) => String(row.id)).sort()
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
  const script = fileURLToPath(new URL('../../scripts/db/sharing-count.mjs', import.meta.url))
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
    [ana, ben, cho].map((id, index) => ({
      id,
      email: `pg-count-${index}@example.test`,
      name: `Person ${index}`,
      username: `pg_count_${index}`,
    })),
  )
})

beforeEach(async () => {
  await db.delete(events)
  await db.delete(eventSeries)
  await db.delete(googleImportCalendars)
  await db.delete(accounts)
})

describe('what is counted', () => {
  const NONE = {
    loose: 0,
    looseFixed: 0,
    looseUnwritten: 0,
    looseLinked: 0,
    people: 0,
    manyGoogleSignIns: 0,
  }

  it('counts nothing in an empty database', async () => {
    expect(await counts()).toEqual(NONE)
  })

  it('counts a session looser by its level, by a switch or by a detail, once each', async () => {
    const series = await addSeries({ details: [note('n1', false), note('n2', true)] })
    await addSession(series)
    await addSession(series, { visibility: 'busy', locationVisible: true })
    await addSession(series, { visibility: 'busy', descriptionVisible: true })
    await addSession(series, { visibility: 'busy', details: [note('n1', true)] })
    await addSession(series, {
      visibility: 'public',
      locationVisible: true,
      details: [note('n1', true)],
    })
    // As the series, stricter, and with a detail of its own.
    await addSession(series, { visibility: 'busy', details: [note('n1', false)] })
    await addSession(series, { visibility: 'private', details: [note('n2', false)] })
    await addSession(series, { visibility: 'busy', details: [note('own', true)] })
    expect(await counts()).toEqual({ ...NONE, loose: 5, looseUnwritten: 5, people: 1 })
  })

  it('counts upcoming, pending sessions of a series only', async () => {
    const series = await addSeries()
    await addSession(series, { startAt: soon(-1), endAt: soon(1) })
    await addSession(series, { status: 'completed' })
    await addSession(series, { startAt: null, endAt: null })
    await addSession(null)
    expect(await counts()).toEqual(NONE)
    await addSession(series, { allDay: true })
    expect(await counts()).toEqual({ ...NONE, loose: 1, looseUnwritten: 1, people: 1 })
  })

  it('keeps fixed sessions apart, and out of the written and linked counts', async () => {
    const series = await addSeries()
    await addSession(series)
    await addSession(series, { updatedAt: soon() })
    await addSession(series, { fixed: true })
    await addSession(series, { fixed: true })
    await addSession(series, { fixed: true, updatedAt: soon() })
    expect(await counts()).toEqual({
      ...NONE,
      loose: 2,
      looseFixed: 3,
      looseUnwritten: 1,
      people: 1,
    })
  })

  it('counts the ones a Google link names, whatever its state', async () => {
    const series = await addSeries()
    const linked = [
      await addSession(series),
      await addSession(series),
      await addSession(series, { fixed: true }),
      await addSession(series, { visibility: 'busy' }),
    ]
    await addSession(series)
    const calendarId = 'calendar@example.test'
    await db
      .insert(googleImportCalendars)
      .values({ userId: ana, calendarId, summary: 'Walks', accessRole: 'owner' })
    await db.insert(googleEventLinks).values(
      linked.map((eventId, index) => ({
        userId: ana,
        calendarId,
        googleEventId: `item-${index}`,
        recurringEventId: 'master-1',
        originalStartAt: soon(index),
        kind: 'override' as const,
        state: index === 0 ? ('detached' as const) : ('active' as const),
        etag: '"1"',
        eventId,
      })),
    )
    expect(await counts()).toEqual({
      ...NONE,
      loose: 3,
      looseFixed: 1,
      looseUnwritten: 3,
      looseLinked: 2,
      people: 1,
    })
  })

  it('counts each person once, with fixed sessions or not', async () => {
    const own = await addSeries()
    await addSession(own)
    await addSession(own, { fixed: true })
    const bens = await addSeries({ userId: ben })
    await addSession(bens, { userId: ben, fixed: true })
    await addSession(await addSeries({ userId: cho }), { userId: cho, visibility: 'private' })
    expect(await counts()).toEqual({
      ...NONE,
      loose: 1,
      looseFixed: 2,
      looseUnwritten: 1,
      people: 2,
    })
  })

  it('counts the people with more than one Google sign-in row', async () => {
    const account = (userId: string, provider: string, providerAccountId: string) => ({
      userId,
      provider,
      providerAccountId,
      type: 'oidc' as const,
    })
    await db
      .insert(accounts)
      .values([
        account(ana, 'google', 'a1'),
        account(ana, 'google', 'a2'),
        account(ana, 'google', 'a3'),
        account(ben, 'google', 'b1'),
        account(ben, 'other', 'b2'),
        account(cho, 'google', 'c1'),
      ])
    expect(await counts()).toEqual({ ...NONE, manyGoogleSignIns: 1 })
  })
})

describe('"looser" is the rule the app uses', () => {
  const on = note('n1', true)
  const off = note('n1', false)
  const unmarked = { id: 'n1', kind: 'note', text: 'Text n1' }
  /** Stored lists, the series' then the session's; the odd ones are values the column can hold. */
  const LISTS: readonly (readonly [unknown, unknown])[] = [
    [[], []],
    [[off], [on]],
    [[on], [on]],
    [[off], [off]],
    [[on], [off]],
    [[], [on]],
    [[off], []],
    [[unmarked], [on]],
    [[off], [unmarked]],
    [[off], [{ ...on, shared: 'true' }]],
    [[{ ...on, shared: 'true' }], [on]],
    [
      [on, note('n2', false)],
      [on, note('n2', true)],
    ],
    [
      [on, note('n2', false)],
      [note('n3', true), on],
    ],
    [[on, off], [on]],
    [[{ ...off, id: 5 }], [{ ...on, id: 5 }]],
    [
      [null, 'n1', ['n1'], off],
      [7, on],
    ],
    [{ n1: off }, [on]],
    [[off], { n1: on }],
    [[off], null],
  ]

  async function insertAll(
    pairs: readonly { series: SeriesInsert & { id: string }; session: EventInsert }[],
  ): Promise<void> {
    for (let from = 0; from < pairs.length; from += INSERT_ROWS) {
      const chunk = pairs.slice(from, from + INSERT_ROWS)
      await db.insert(eventSeries).values(chunk.map(({ series }) => series))
      await db.insert(events).values(chunk.map(({ session }) => session))
    }
  }

  /** Stored as given: the column's type holds valid lists only. */
  function stored<T>(value: unknown): T {
    return sql`${JSON.stringify(value)}::jsonb` as T
  }

  it('for every pair of levels, both switches and every kind of stored list', async () => {
    const pairs = LEVELS.flatMap((seriesLevel) =>
      LEVELS.flatMap((level) =>
        SWITCHES.flatMap((seriesLocation) =>
          SWITCHES.flatMap((location) =>
            SWITCHES.flatMap((seriesDescription) =>
              SWITCHES.flatMap((description) =>
                LISTS.map(([seriesList, list]) => {
                  const before = {
                    visibility: seriesLevel,
                    locationVisible: seriesLocation,
                    descriptionVisible: seriesDescription,
                  }
                  const change = {
                    visibility: level,
                    locationVisible: location,
                    descriptionVisible: description,
                  }
                  const id = crypto.randomUUID()
                  return {
                    id,
                    looser: loosensSharing(
                      { ...before, details: storedBlockShares(seriesList) },
                      { ...change, details: storedBlockShares(list) },
                    ),
                    series: {
                      id,
                      userId: ana,
                      title: 'Walk',
                      freq: 'daily' as const,
                      startMinutes: 600,
                      durationMin: 60,
                      ...before,
                      details: stored<SeriesInsert['details']>(seriesList),
                    },
                    session: {
                      id,
                      seriesId: id,
                      userId: ana,
                      title: 'Walk',
                      startAt: soon(),
                      endAt: soon(25),
                      ...change,
                      details: stored<EventInsert['details']>(list),
                    },
                  }
                }),
              ),
            ),
          ),
        ),
      ),
    )
    await insertAll(pairs)
    const looser = pairs.filter((pair) => pair.looser).map(({ id }) => id)
    // Level not looser (10 of 16), neither switch looser (3 of 4 each), and a list that is not.
    const listsNotLooser = LISTS.length - 6
    expect(pairs.length - looser.length).toBe(10 * 9 * listsNotLooser)
    expect(await looserIds()).toEqual(looser.sort())
  })

  it("with a weekday's own list, on the weekday the series' zone gives", async () => {
    const variants: DayVariant[] = [
      { weekday: 1, details: [note('n1', false)] },
      { weekday: 2, title: 'Long walk' },
      { weekday: 4, details: [] },
      { weekday: 6, details: [note('n1', false), note('n2', true)] },
    ]
    const zones = [null, 'UTC', 'America/New_York', 'Asia/Kolkata', 'Pacific/Kiritimati']
    const lists = [[note('n1', true), note('n2', false)], [note('n1', false)]]
    const hours = Array.from({ length: 56 }, (_, index) => 1 + index * 3)
    const looser: string[] = []
    for (const timeZone of zones) {
      for (const details of lists) {
        const series = await addSeries({ timeZone, dayVariants: variants, details })
        const sessions = hours.map((hour) => ({
          id: crypto.randomUUID(),
          seriesId: series,
          userId: ana,
          title: 'Walk',
          startAt: soon(hour),
          endAt: soon(hour + 1),
          visibility: 'busy' as const,
          locationVisible: false,
          descriptionVisible: false,
          details: [note('n1', true), note('n2', true)],
        }))
        await db.insert(events).values(sessions)
        for (const session of sessions) {
          const { year, month, day } = zonedWallClock(
            timeZone ?? DEFAULT_TIME_ZONE,
            session.startAt,
          )
          const weekday = new Date(Date.UTC(year, month, day)).getUTCDay()
          const variant = variants.find((one) => one.weekday === weekday)
          const before = { ...session, details: variant?.details ?? details }
          if (loosensSharing(before, session)) looser.push(session.id)
        }
      }
    }
    expect(looser.length).toBeGreaterThan(0)
    expect(looser.length).toBeLessThan(zones.length * lists.length * hours.length)
    expect(await looserIds()).toEqual(looser.sort())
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
    expect(run(['./support/writable-batch.mjs'])).toEqual({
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
  it('prints the six lines and nothing else', async () => {
    const series = await addSeries()
    for (let made = 0; made < 6; made += 1) {
      await addSession(series, made < 4 ? {} : { updatedAt: soon() })
    }
    for (let made = 0; made < 5; made += 1) await addSession(series, { fixed: true })
    expect(run()).toEqual({
      status: 0,
      err: '',
      out: [
        '1. Upcoming sessions shared more openly than their series, not fixed: 6',
        '2. Upcoming sessions shared more openly than their series, fixed: 5',
        '3. Of 1, never written since they were created: under 5',
        '4. Of 1, linked to Google: 0',
        '5. People with any of 1 or 2: under 5',
        '6. People with more than one Google sign-in: 0',
        '',
      ].join('\n'),
    })
  })

  it("prints one fixed line, never the database's own words, when a statement fails", async () => {
    const series = await addSeries({
      timeZone: 'Nowhere/Made_Up',
      dayVariants: [{ weekday: 1, title: 'Walk' }],
    })
    // As open as its series by its level, so its detail, and with it the zone, is read.
    await addSession(series, { visibility: 'busy', details: [note('n1', true)] })
    await expect(counts()).rejects.toThrow('Nowhere/Made_Up')
    expect(run()).toEqual({ status: 1, out: '', err: FAILED })
  })
})
