import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// "All in series" move and resize work local time out from the zone's offsets
// (`zoneClock`, `zoneInstant`), so Postgres is sent no zone name. The snapshots
// hold what the same edits stored while Postgres read the zone by its name, on
// both clock-change nights: a skipped time, a repeated hour, an end crossing
// the change. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { createSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'
import { restoreFetch, statementsOf } from './support/race'

const OWNER = '11600000-0000-4000-8000-000000001160'
const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE

interface Edit {
  /** The app's clock when the series is created and edited: a plain day before the night. */
  readonly now: string
  readonly zone: string
  readonly startMinutes: number
  readonly durationMin: number
  /** On the first upcoming session: its start moved by, and its new length. */
  readonly moveMin: number
  readonly lengthMin: number
}

beforeAll(async () => {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-zone@example.test', name: 'Owner', username: 'pg_zone' })
})

afterEach(async () => {
  restoreFetch()
  vi.useRealTimers()
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

async function pendingOf(seriesId: string) {
  return db
    .select({ id: events.id, startAt: events.startAt, endAt: events.endAt })
    .from(events)
    .where(
      and(eq(events.userId, OWNER), eq(events.seriesId, seriesId), gt(events.startAt, new Date())),
    )
    .orderBy(asc(events.startAt))
}

/** A daily series made at the frozen `now`, then stored under `zone` as an older row may be. */
async function daily(edit: Edit, zone = edit.zone): Promise<string> {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(edit.now) })
  const created = await createSeriesFor(OWNER, {
    title: 'Walk',
    freq: 'daily',
    startMinutes: edit.startMinutes,
    durationMin: edit.durationMin,
    timeZone: edit.zone,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  await db.update(eventSeries).set({ timeZone: zone }).where(eq(eventSeries.id, created.data.id))
  return created.data.id
}

async function editFirst(seriesId: string, { moveMin, lengthMin }: Edit): Promise<unknown> {
  const [first] = await pendingOf(seriesId)
  const start = new Date(+first!.startAt! + moveMin * MS_PER_MINUTE)
  return updateSeriesOccurrencesFor(OWNER, {
    eventId: first!.id,
    startAt: start.toISOString(),
    endAt: new Date(+start + lengthMin * MS_PER_MINUTE).toISOString(),
  })
}

const short = (at: Date): string => at.toISOString().slice(5, 16)

/** The rows of the six days after `now`'s first, then the series' first start and mark. */
async function stored(seriesId: string, now: string): Promise<string[]> {
  const until = +new Date(now) + 6 * MS_PER_DAY
  const rows = (await pendingOf(seriesId)).filter((row) => +row.startAt! < until)
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  return [
    ...rows.map((row) => `${short(row.startAt!)} ${short(row.endAt!)}`),
    `rule ${series!.startMinutes}+${series!.durationMin} mark ${series!.generatedThrough?.toISOString()}`,
  ]
}

async function run(edit: Edit, zone = edit.zone): Promise<string[]> {
  const seriesId = await daily(edit, zone)
  expect(await editFirst(seriesId, edit)).toHaveProperty('data')
  return stored(seriesId, edit.now)
}

const SPRING = { now: '2026-03-05T17:00:00Z', zone: 'America/New_York' }
const FALL = { now: '2026-10-29T16:00:00Z', zone: 'America/New_York' }
const NUUK = { now: '2026-03-25T15:00:00Z', zone: 'America/Nuuk' }

const moveIntoGap = { ...SPRING, startMinutes: 90, durationMin: 30, moveMin: 60, lengthMin: 30 }
const resizeIntoGap = { ...SPRING, startMinutes: 30, durationMin: 30, moveMin: 0, lengthMin: 120 }
const moveAcrossSpring = {
  ...SPRING,
  startMinutes: 60,
  durationMin: 30,
  moveMin: 15,
  lengthMin: 180,
}
const moveIntoRepeat = { ...FALL, startMinutes: 30, durationMin: 30, moveMin: 60, lengthMin: 30 }
const resizeIntoRepeat = { ...FALL, startMinutes: 30, durationMin: 30, moveMin: 0, lengthMin: 60 }
const resizeAcrossFall = { ...FALL, startMinutes: 30, durationMin: 30, moveMin: 0, lengthMin: 180 }
const dayEndingGap = { ...NUUK, startMinutes: 22 * 60, durationMin: 30, moveMin: 75, lengthMin: 45 }

describe('an "All in series" move or resize over a clock change stores what it did', () => {
  it('a move into the skipped hour', async () => {
    expect(await run(moveIntoGap)).toMatchInlineSnapshot(`
      [
        "03-06T07:30 03-06T08:00",
        "03-07T07:30 03-07T08:00",
        "03-08T07:00 03-08T07:30",
        "03-09T06:30 03-09T07:00",
        "03-10T06:30 03-10T07:00",
        "03-11T06:30 03-11T07:00",
        "rule 150+30 mark 2026-04-30T18:00:00.000Z",
      ]
    `)
  })
  it('a resize that ends in the skipped hour', async () => {
    expect(await run(resizeIntoGap)).toMatchInlineSnapshot(`
      [
        "03-06T05:30 03-06T07:30",
        "03-07T05:30 03-07T07:30",
        "03-08T05:30 03-08T07:00",
        "03-09T04:30 03-09T06:30",
        "03-10T04:30 03-10T06:30",
        "03-11T04:30 03-11T06:30",
        "rule 30+120 mark 2026-04-30T17:00:00.000Z",
      ]
    `)
  })
  it('a move whose end crosses the spring change', async () => {
    expect(await run(moveAcrossSpring)).toMatchInlineSnapshot(`
      [
        "03-06T06:15 03-06T09:15",
        "03-07T06:15 03-07T09:15",
        "03-08T06:15 03-08T08:15",
        "03-09T05:15 03-09T08:15",
        "03-10T05:15 03-10T08:15",
        "03-11T05:15 03-11T08:15",
        "rule 75+180 mark 2026-04-30T17:15:00.000Z",
      ]
    `)
  })
  it('a move into the repeated hour', async () => {
    expect(await run(moveIntoRepeat)).toMatchInlineSnapshot(`
      [
        "10-30T05:30 10-30T06:00",
        "10-31T05:30 10-31T06:00",
        "11-01T05:30 11-01T07:00",
        "11-02T06:30 11-02T07:00",
        "11-03T06:30 11-03T07:00",
        "11-04T06:30 11-04T07:00",
        "rule 90+30 mark 2026-12-24T17:00:00.000Z",
      ]
    `)
  })
  it('a resize that ends in the repeated hour', async () => {
    expect(await run(resizeIntoRepeat)).toMatchInlineSnapshot(`
      [
        "10-30T04:30 10-30T05:30",
        "10-31T04:30 10-31T05:30",
        "11-01T04:30 11-01T05:30",
        "11-02T05:30 11-02T06:30",
        "11-03T05:30 11-03T06:30",
        "11-04T05:30 11-04T06:30",
        "rule 30+60 mark 2026-12-24T16:00:00.000Z",
      ]
    `)
  })
  it('a resize whose end crosses the fall change', async () => {
    expect(await run(resizeAcrossFall)).toMatchInlineSnapshot(`
      [
        "10-30T04:30 10-30T07:30",
        "10-31T04:30 10-31T07:30",
        "11-01T04:30 11-01T08:30",
        "11-02T05:30 11-02T08:30",
        "11-03T05:30 11-03T08:30",
        "11-04T05:30 11-04T08:30",
        "rule 30+180 mark 2026-12-24T16:00:00.000Z",
      ]
    `)
  })
  it('a move into a gap that ends the day', async () => {
    expect(await run(dayEndingGap)).toMatchInlineSnapshot(`
      [
        "03-26T01:15 03-26T02:00",
        "03-27T01:15 03-27T02:00",
        "03-28T01:15 03-28T02:00",
        "03-29T00:15 03-29T01:00",
        "03-30T00:15 03-30T01:00",
        "03-31T00:15 03-31T01:00",
        "rule 1395+45 mark 2026-05-20T16:15:00.000Z",
      ]
    `)
  })
})

/** A plain move of an evening series, for what is read of its zone. */
const PLAIN = { ...SPRING, startMinutes: 18 * 60, durationMin: 60, moveMin: 60, lengthMin: 60 }
const RESIZE = { ...PLAIN, moveMin: 0, lengthMin: 90 }

describe('a series stored under a name Postgres refuses', () => {
  it.each([
    ['a move', PLAIN],
    ['a resize', RESIZE],
  ])('takes %s on the wall clock Node reads for it', async (_, edit) => {
    // `AET` is Australia/Sydney to Intl, and no zone to Postgres.
    const sydney = { ...edit, zone: 'Australia/Sydney' }
    const byName = await run(sydney)
    await db.delete(events).where(eq(events.userId, OWNER))
    await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))

    expect(await run(sydney, 'AET')).toEqual(byName)
  })

  it.each([
    ['a move', PLAIN],
    ['a resize', RESIZE],
  ])('takes %s read as UTC when nobody knows it', async (_, edit) => {
    const utc = { ...edit, zone: 'UTC' }
    const byName = await run(utc)
    await db.delete(events).where(eq(events.userId, OWNER))
    await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))

    expect(await run(utc, 'Bogus/Zone')).toEqual(byName)
  })
})

describe('the statements of a move and of a resize', () => {
  it.each([
    ['a move', PLAIN],
    ['a resize', RESIZE],
  ])('give Postgres no zone name to read a time in: %s', async (_, edit) => {
    const seriesId = await daily(edit)
    const sent: string[] = []
    const send = globalThis.fetch
    globalThis.fetch = (input, init) => {
      sent.push(...statementsOf(init))
      return send(input, init)
    }

    expect(await editFirst(seriesId, edit)).toHaveProperty('data')

    const zones = sent.flatMap((sql) => [...sql.matchAll(/at time zone (\S+)/gi)].map((m) => m[1]!))
    expect(sent.length).toBeGreaterThan(0)
    expect(zones.filter((zone) => !/^'UTC'/i.test(zone))).toEqual([])
  })
})

/** Far above the plan of a move as written, far below one with its subqueries merged in. */
const PLAN_LIMIT_CHARS = 2_000_000

interface Sent {
  readonly query: string
  readonly params: readonly unknown[]
}

describe('the plan of a move', () => {
  // Every use of a wall clock holds the zone's offsets. Were Postgres to merge
  // the subqueries that read them into the statement, each nesting would copy
  // them all again, until the server ran out of memory.
  it('holds no copy of the zone’s offsets for each use of a value', async () => {
    const seriesId = await daily(PLAIN)
    await db
      .update(eventSeries)
      .set({ dayVariants: [{ weekday: 0, startMinutes: 9 * 60, durationMin: 45 }] })
      .where(eq(eventSeries.id, seriesId))
    let explain: (() => Promise<Response>) | undefined
    const send = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const body = JSON.parse(init!.body as string) as Sent & { queries?: Sent[] }
      const update = (body.queries ?? [body]).find((sent) =>
        sent.query.startsWith('update "events"'),
      )
      if (update) {
        const query = `explain (verbose, costs off) ${update.query}`
        explain ??= () => send(input, { ...init, body: JSON.stringify({ ...update, query }) })
      }
      return send(input, init)
    }
    expect(await editFirst(seriesId, PLAIN)).toHaveProperty('data')

    const response = await explain!()
    expect(response.ok).toBe(true)
    expect((await response.text()).length).toBeLessThan(PLAN_LIMIT_CHARS)
  })
})
