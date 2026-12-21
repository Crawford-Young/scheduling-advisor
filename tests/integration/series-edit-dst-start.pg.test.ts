import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// An "All in series" move starts every row where generation would (#555), on a
// real Postgres. A new start that falls in a fall-back's repeated hour or a
// spring-forward's skipped hour is resolved by generation's rule
// (`wallClockToUtc`): a repeated wall clock at its FIRST occurrence, a skipped
// one at the gap's end. Postgres's own `AT TIME ZONE` takes the second
// occurrence and pushes a skipped time an hour later, so before #555 a moved
// row and the slot generation builds from the moved rule stood at different
// instants. The series' first start (`startsAt`) and its mark
// (`generatedThrough`) move by the same rule. Each case creates a daily series
// anchored on a New York DST night, plants its mark there, moves the next
// day's occurrence an hour later "All in series", then compares every row with
// the slot generation builds from the moved rule. A row that stands where
// generation put a skipped rule time (a 02:30 rule's 03:00 EDT) moves from
// the rule's own time, as the moved rule generates it (#561), and an "All in
// series" resize with no move ends that row from the rule's time too (#563). A slot
// typed in a gap (02:30 on New York's change day, 23:15 in Nuuk's day-ending gap, #631)
// is stored as typed, the rule at the typed slot and every row where generation puts it (#616). Only
// `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import { generateSeriesSeeds, resolveGenerationWindow } from '@/lib/series-generation'
import { createSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '55500000-0000-4000-8000-000000000555'
const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE
const NEW_YORK = 'America/New_York'
const MOVE_MIN = 60
/** The edited row's own resize in the #563 edited-row case. */
const EDIT_RESIZE_MIN = 30

interface Occurrence {
  readonly id: string
  readonly startAt: Date
  readonly endAt: Date
}

interface DstCase {
  /** The app's clock when the series is created and moved: a plain day before the night. */
  readonly now: string
  /** The series' zone, New York when left out. */
  readonly zone?: string
  /** The rule as created: its start in minutes after local midnight, and its length. */
  readonly startMinutes: number
  readonly durationMin: number
  /** The night's slot of the rule as created: the anchor, and the planted mark. */
  readonly anchor: string
  /** Where generation puts the night's slot after the move, and its end. */
  readonly nightStart: string
  readonly nightEnd: string
  /** The move, in minutes of real time on the day after: an hour later when left out. */
  readonly moveMin?: number
  /** Minutes added to the day after's end on top of the move: none when left out. */
  readonly resizeMin?: number
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values({
    id: OWNER,
    email: 'pg-dst-start@example.test',
    name: 'Owner',
    username: 'pg_dst_start',
  })
})

afterEach(async () => {
  vi.useRealTimers()
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
})

async function pendingOf(seriesId: string): Promise<Occurrence[]> {
  const rows = await db
    .select({ id: events.id, startAt: events.startAt, endAt: events.endAt })
    .from(events)
    .where(
      and(
        eq(events.userId, OWNER),
        eq(events.seriesId, seriesId),
        eq(events.status, 'pending'),
        gt(events.startAt, new Date()),
      ),
    )
    .orderBy(asc(events.startAt))
  return rows.map((row) => ({ id: row.id, startAt: row.startAt!, endAt: row.endAt! }))
}

/**
 * A daily New York series anchored on the night, created at the frozen `now`,
 * with its first weeks generated and its mark planted on the night's slot (a
 * mark stands wherever a window or an `until` ended).
 */
async function createAnchored(dst: DstCase, title: string): Promise<string> {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(dst.now) })
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: dst.startMinutes,
    durationMin: dst.durationMin,
    timeZone: dst.zone ?? NEW_YORK,
    anchorStartAt: dst.anchor,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  await db
    .update(eventSeries)
    .set({ generatedThrough: new Date(dst.anchor) })
    .where(eq(eventSeries.id, created.data.id))
  return created.data.id
}

/** "All in series" on the day after the night (a plain day: wall clock = real time). */
async function moveDayAfter(seriesId: string, moveMin = MOVE_MIN, resizeMin = 0): Promise<void> {
  const [, dayAfter] = await pendingOf(seriesId)
  const shift = moveMin * MS_PER_MINUTE
  const moved = await updateSeriesOccurrencesFor(OWNER, {
    eventId: dayAfter!.id,
    startAt: new Date(dayAfter!.startAt.getTime() + shift).toISOString(),
    endAt: new Date(dayAfter!.endAt.getTime() + shift + resizeMin * MS_PER_MINUTE).toISOString(),
  })
  expect(moved).toHaveProperty('data')
}

/**
 * Each slot's end as generation builds it from the series' stored (moved) rule,
 * by start: over the sliding window and a day past it, where a row moved later
 * than its day lands.
 */
async function generatedSlots(seriesId: string): Promise<Map<string, string>> {
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  const window = resolveGenerationWindow(new Date())
  const seeds = generateSeriesSeeds({
    series: { ...series!, generatedThrough: null },
    window: { from: window.from, to: new Date(window.to.getTime() + MS_PER_DAY) },
  })
  return new Map(seeds.map((seed) => [seed.startAt.toISOString(), seed.endAt.toISOString()]))
}

/**
 * Moves (or resizes, #563) the day after the night "All in series", then compares the night's row,
 * the series' marks and every row with the slot generation builds from the moved rule.
 */
async function movesLikeGeneration(title: string, dst: DstCase): Promise<void> {
  const id = await createAnchored(dst, title)

  await moveDayAfter(id, dst.moveMin, dst.resizeMin)

  // Soft: the night's row and the series' marks each report, whichever is off.
  const rows = await pendingOf(id)
  expect
    .soft({ start: rows[0]?.startAt.toISOString(), end: rows[0]?.endAt.toISOString() })
    .toEqual({
      start: new Date(dst.nightStart).toISOString(),
      end: new Date(dst.nightEnd).toISOString(),
    })
  const [series] = await db
    .select({ startsAt: eventSeries.startsAt, generatedThrough: eventSeries.generatedThrough })
    .from(eventSeries)
    .where(eq(eventSeries.id, id))
  expect
    .soft({
      startsAt: series?.startsAt?.toISOString(),
      generatedThrough: series?.generatedThrough?.toISOString(),
    })
    .toEqual({
      startsAt: new Date(dst.nightStart).toISOString(),
      generatedThrough: new Date(dst.nightStart).toISOString(),
    })
  const generated = await generatedSlots(id)
  for (const row of rows) {
    const start = row.startAt.toISOString()
    expect({ start, end: row.endAt.toISOString() }).toEqual({ start, end: generated.get(start) })
  }
}

describe('an "All in series" start in a DST change lands where generation puts it (#555)', () => {
  it.each<[string, DstCase]>([
    [
      // 01:30 EST + 1 h is the skipped 02:30: the gap's end, 03:00 EDT (Postgres: 03:30).
      // Its 30 minutes are measured from there (#584): 03:30 EDT.
      'a move into the spring-forward gap, New York 2026-03-08',
      {
        now: '2026-03-05T17:00:00Z',
        startMinutes: 90,
        durationMin: 30,
        anchor: '2026-03-08T06:30:00Z',
        nightStart: '2026-03-08T07:00:00Z',
        nightEnd: '2026-03-08T07:30:00Z',
      },
    ],
    [
      // 00:30 EDT + 1 h is the repeated 01:30: its first, 01:30 EDT (Postgres: 01:30 EST).
      'a move into the fall-back repeated hour, New York 2026-11-01',
      {
        now: '2026-10-29T16:00:00Z',
        startMinutes: 30,
        durationMin: 30,
        anchor: '2026-11-01T04:30:00Z',
        nightStart: '2026-11-01T05:30:00Z',
        nightEnd: '2026-11-01T07:00:00Z',
      },
    ],
  ])('%s', movesLikeGeneration)
})

describe('a row at a skipped rule time moves from the rule’s own time (#561)', () => {
  it.each<[string, DstCase]>([
    [
      // The 02:30 rule's row stands at the gap's end, 03:00 EDT. The moved rule,
      // 03:30, generates 03:30 EDT; the row's own 03:00 + 1 h would be 04:00 EDT.
      'a 02:30 rule moved an hour later, New York 2026-03-08',
      {
        now: '2026-03-05T17:00:00Z',
        startMinutes: 150,
        durationMin: 30,
        anchor: '2026-03-08T07:00:00Z',
        nightStart: '2026-03-08T07:30:00Z',
        nightEnd: '2026-03-08T08:00:00Z',
      },
    ],
    [
      // The 02:00 rule's row stands at 03:00 EDT. Moved 55 minutes earlier the rule
      // generates 01:05 EST; the row's own 02:05 is skipped and stays at 03:00 EDT.
      'a 02:00 rule moved 55 minutes earlier, New York 2026-03-08',
      {
        now: '2026-03-05T17:00:00Z',
        startMinutes: 120,
        durationMin: 30,
        anchor: '2026-03-08T07:00:00Z',
        nightStart: '2026-03-08T06:05:00Z',
        nightEnd: '2026-03-08T06:35:00Z',
        moveMin: -55,
      },
    ],
    [
      // 02:30 + 21:15 is 23:45 the same day; the row's own 03:00 + 21:15 is the next day.
      'a 02:30 rule moved to 23:45, New York 2026-03-08',
      {
        now: '2026-03-05T17:00:00Z',
        startMinutes: 150,
        durationMin: 30,
        anchor: '2026-03-08T07:00:00Z',
        nightStart: '2026-03-09T03:45:00Z',
        nightEnd: '2026-03-09T04:15:00Z',
        moveMin: 21 * 60 + 15,
      },
    ],
    [
      // Nuuk's gap ends the day (Saturday 23:00 → Sunday 00:00): the 23:15 rule's row
      // stands at 22:15 (-02). Moved an hour later the rule generates Sunday 00:15 (-01);
      // the row's own 22:15 + 1 h is the skipped 23:15 again, so it would not move.
      'a 23:15 rule moved an hour later, Nuuk 2026-03-28',
      {
        now: '2026-03-25T15:00:00Z',
        zone: 'America/Nuuk',
        startMinutes: 23 * 60 + 15,
        durationMin: 30,
        anchor: '2026-03-29T00:15:00Z',
        nightStart: '2026-03-29T01:15:00Z',
        nightEnd: '2026-03-29T01:45:00Z',
      },
    ],
  ])('%s', movesLikeGeneration)

  it('leaves the edited row where it was dropped, the rest on the moved rule', async () => {
    const id = await createAnchored(
      {
        now: '2026-03-05T17:00:00Z',
        startMinutes: 150,
        durationMin: 30,
        anchor: '2026-03-08T07:00:00Z',
        nightStart: '2026-03-08T07:00:00Z',
        nightEnd: '2026-03-08T07:30:00Z',
      },
      'the night row dragged itself',
    )
    // The 02:30 rule's night row, shown at 03:00 EDT, dragged to 04:00 EDT: one
    // wall-clock hour, so the rule moves to 03:30.
    const [night, dayAfter] = await pendingOf(id)
    const hour = MOVE_MIN * MS_PER_MINUTE
    const moved = await updateSeriesOccurrencesFor(OWNER, {
      eventId: night!.id,
      startAt: new Date(night!.startAt.getTime() + hour).toISOString(),
      endAt: new Date(night!.endAt.getTime() + hour).toISOString(),
    })
    expect(moved).toHaveProperty('data')

    const rows = await pendingOf(id)
    expect(rows.slice(0, 2).map((row) => [row.id, row.startAt.toISOString()])).toEqual([
      [night!.id, '2026-03-08T08:00:00.000Z'],
      [dayAfter!.id, '2026-03-09T07:30:00.000Z'],
    ])
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    expect(series?.startMinutes).toBe(3 * 60 + 30)
  })
})

describe('a row at a skipped rule time is resized from the rule’s own time (#563)', () => {
  it.each<[string, DstCase]>([
    [
      // The 02:30 rule's row stands at the gap's end, 03:00 EDT. Resized to 60 minutes
      // the rule generates 03:00–04:00 EDT: an end is measured from where a start the
      // gap moved forward landed (#584), as the row's own 03:00 + 1 h is.
      'a 02:30 rule resized to an hour, New York 2026-03-08',
      {
        now: '2026-03-05T17:00:00Z',
        startMinutes: 150,
        durationMin: 30,
        anchor: '2026-03-08T07:00:00Z',
        nightStart: '2026-03-08T07:00:00Z',
        nightEnd: '2026-03-08T08:00:00Z',
        moveMin: 0,
        resizeMin: 30,
      },
    ],
    [
      // Nuuk's gap ends the day: the 23:15 rule's row stands at 22:15 (-02). Resized to
      // 90 minutes the rule generates Sunday 00:45 (-01); the row's own 22:15 + 90 min is 23:45.
      'a 23:15 rule resized to 90 minutes, Nuuk 2026-03-28',
      {
        now: '2026-03-25T15:00:00Z',
        zone: 'America/Nuuk',
        startMinutes: 23 * 60 + 15,
        durationMin: 30,
        anchor: '2026-03-29T00:15:00Z',
        nightStart: '2026-03-29T00:15:00Z',
        nightEnd: '2026-03-29T01:45:00Z',
        moveMin: 0,
        resizeMin: 60,
      },
    ],
  ])('%s', movesLikeGeneration)

  it('ends the edited row where it was dropped, the rest on the resized rule', async () => {
    const id = await createAnchored(
      {
        now: '2026-03-05T17:00:00Z',
        startMinutes: 150,
        durationMin: 30,
        anchor: '2026-03-08T07:00:00Z',
        nightStart: '2026-03-08T07:00:00Z',
        nightEnd: '2026-03-08T07:30:00Z',
      },
      'the night row resized itself',
    )
    // The 02:30 rule's night row, shown at 03:00–03:30 EDT, dragged to end at
    // 04:00 EDT: one wall-clock hour long, so the rule lasts 60 minutes.
    const [night, dayAfter] = await pendingOf(id)
    const resized = await updateSeriesOccurrencesFor(OWNER, {
      eventId: night!.id,
      startAt: night!.startAt.toISOString(),
      endAt: new Date(night!.endAt.getTime() + EDIT_RESIZE_MIN * MS_PER_MINUTE).toISOString(),
    })
    expect(resized).toHaveProperty('data')

    const rows = await pendingOf(id)
    expect(
      rows.slice(0, 2).map((row) => [row.id, row.startAt.toISOString(), row.endAt.toISOString()]),
    ).toEqual([
      [night!.id, '2026-03-08T07:00:00.000Z', '2026-03-08T08:00:00.000Z'],
      [dayAfter!.id, '2026-03-09T06:30:00.000Z', '2026-03-09T07:30:00.000Z'],
    ])
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    expect(series).toMatchObject({ startMinutes: 150, durationMin: 60 })
  })
})

describe('a row dropped on the other reading of a fall-back hour lands there (#208)', () => {
  // New York 2026-11-01: 01:15 reads twice, EDT (05:15Z) then EST (06:15Z). A drop
  // from one to the other moves the wall clock by nothing, so the rule and every
  // other row stay; the edited row still lands where it was dropped.
  const FALL: DstCase = {
    now: '2026-10-29T16:00:00Z',
    startMinutes: 75,
    durationMin: 30,
    anchor: '2026-11-01T05:15:00Z',
    nightStart: '2026-11-01T05:15:00Z',
    nightEnd: '2026-11-01T05:45:00Z',
  }
  const FIRST = { start: '2026-11-01T05:15:00.000Z', end: '2026-11-01T05:45:00.000Z' }
  const SECOND = { start: '2026-11-01T06:15:00.000Z', end: '2026-11-01T06:45:00.000Z' }
  const SENT_AT = new Date('2026-10-29T12:00:00Z')

  async function dropNight(
    from: typeof FIRST,
    to: typeof FIRST,
  ): Promise<{ rows: Occurrence[]; night: Occurrence; dayAfter: Occurrence }> {
    const id = await createAnchored(FALL, 'dropped on the other 01:15')
    const [night, dayAfter] = await pendingOf(id)
    // Every row's reminder already went, so a re-armed one reads null.
    await db.update(events).set({ reminderSentAt: SENT_AT }).where(eq(events.seriesId, id))
    await db
      .update(events)
      .set({ startAt: new Date(from.start), endAt: new Date(from.end) })
      .where(eq(events.id, night!.id))

    const dropped = await updateSeriesOccurrencesFor(OWNER, {
      eventId: night!.id,
      startAt: to.start,
      endAt: to.end,
    })
    expect(dropped).toHaveProperty('data')

    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    expect(series).toMatchObject({ startMinutes: 75, durationMin: 30 })
    return { rows: await pendingOf(id), night: night!, dayAfter: dayAfter! }
  }

  async function reminderOf(id: string): Promise<Date | null> {
    const [row] = await db
      .select({ reminderSentAt: events.reminderSentAt })
      .from(events)
      .where(eq(events.id, id))
    return row!.reminderSentAt
  }

  it.each([
    ['from the first 01:15 to the second', FIRST, SECOND],
    ['from the second 01:15 to the first', SECOND, FIRST],
  ])('%s', async (_title, from, to) => {
    const { rows, night, dayAfter } = await dropNight(from, to)

    const byId = new Map(
      rows.map((row) => [row.id, [row.startAt.toISOString(), row.endAt.toISOString()]]),
    )
    expect(byId.get(night.id)).toEqual([to.start, to.end])
    expect(byId.get(dayAfter.id)).toEqual([
      dayAfter.startAt.toISOString(),
      dayAfter.endAt.toISOString(),
    ])
    expect(await reminderOf(night.id)).toBeNull()
    expect(await reminderOf(dayAfter.id)).toEqual(SENT_AT)
  })
})

describe('an "All in series" slot typed in a spring-forward gap is stored as typed (#616)', () => {
  const NUUK = 'America/Nuuk'
  /** Nuuk's rule as created, 13:15, and the slot typed in its day-ending gap, 23:15. */
  const NUUK_RULE_MINUTES = 13 * 60 + 15
  const NUUK_TYPED_MINUTES = 23 * 60 + 15
  /** A daily 09:00 hour in New York, created before the change day (2026-03-08). */
  async function createNineAm(title: string): Promise<string> {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-05T17:00:00Z') })
    const created = await createSeriesFor(OWNER, {
      title,
      freq: 'daily',
      startMinutes: 540,
      durationMin: 60,
      timeZone: NEW_YORK,
      anchorStartAt: '2026-03-05T14:00:00Z',
    })
    if (!('data' in created)) throw new Error('the series was not created')
    return created.data.id
  }

  /** The pending rows by their day in `timeZone` (New York when left out), as ISO start and end. */
  async function slotsByDay(
    seriesId: string,
    timeZone = NEW_YORK,
  ): Promise<Map<string, [string, string]>> {
    const rows = await pendingOf(seriesId)
    return new Map(
      rows.map((row) => [
        row.startAt.toLocaleDateString('en-CA', { timeZone }),
        [row.startAt.toISOString(), row.endAt.toISOString()],
      ]),
    )
  }

  async function editChangeDay(
    seriesId: string,
    edit: {
      startAt: string
      endAt: string
      wallClockSlot: { startMinutes: number; durationMin: number }
    },
  ): Promise<void> {
    const changeDay = (await pendingOf(seriesId)).find(
      (row) => row.startAt.toISOString() === '2026-03-08T13:00:00.000Z',
    )
    expect(changeDay).toBeDefined()
    const moved = await updateSeriesOccurrencesFor(OWNER, {
      eventId: changeDay!.id,
      allDay: false,
      ...edit,
    })
    expect(moved).toHaveProperty('data')
  }

  it('stores the rule at 02:30 for 30 minutes and puts every row where generation does', async () => {
    const id = await createNineAm('the gap slot typed')
    // The dialog sends the typed slot with the instants generation puts it at:
    // 02:30 stands at the gap's end, 03:00 EDT (07:00Z), and ends 30 minutes on.
    await editChangeDay(id, {
      startAt: '2026-03-08T07:00:00.000Z',
      endAt: '2026-03-08T07:30:00.000Z',
      wallClockSlot: { startMinutes: 150, durationMin: 30 },
    })

    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    expect(series).toMatchObject({ startMinutes: 150, durationMin: 30 })
    const days = await slotsByDay(id)
    expect(days.get('2026-03-07')).toEqual(['2026-03-07T07:30:00.000Z', '2026-03-07T08:00:00.000Z'])
    expect(days.get('2026-03-08')).toEqual(['2026-03-08T07:00:00.000Z', '2026-03-08T07:30:00.000Z'])
    expect(days.get('2026-03-09')).toEqual(['2026-03-09T06:30:00.000Z', '2026-03-09T07:00:00.000Z'])
    const generated = await generatedSlots(id)
    for (const [start, end] of days.values())
      expect({ start, end }).toEqual({ start, end: generated.get(start) })
  })

  it('stores a Nuuk 13:15 rule at 23:15 for 30 minutes, typed in a gap that ends the day', async () => {
    // Nuuk's 2026-03-28 gap ends the day (Saturday 23:00 -02 → Sunday 00:00 -01).
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-03-25T15:00:00Z') })
    const created = await createSeriesFor(OWNER, {
      title: 'the Nuuk gap slot typed',
      freq: 'daily',
      startMinutes: NUUK_RULE_MINUTES,
      durationMin: 60,
      timeZone: NUUK,
      anchorStartAt: '2026-03-25T15:15:00Z',
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const id = created.data.id
    const changeDay = (await pendingOf(id)).find(
      (row) => row.startAt.toISOString() === '2026-03-28T15:15:00.000Z',
    )
    expect(changeDay).toBeDefined()
    // 23:15 typed on Saturday stands at 22:15 -02 (Sunday 00:15Z), as generation
    // moves a slot in a day-ending gap back; its 23:45 end at the gap's end (01:00Z).
    const moved = await updateSeriesOccurrencesFor(OWNER, {
      eventId: changeDay!.id,
      startAt: '2026-03-29T00:15:00.000Z',
      endAt: '2026-03-29T01:00:00.000Z',
      allDay: false,
      wallClockSlot: { startMinutes: NUUK_TYPED_MINUTES, durationMin: 30 },
    })
    expect(moved).toHaveProperty('data')

    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    expect(series).toMatchObject({ startMinutes: NUUK_TYPED_MINUTES, durationMin: 30 })
    const edited = (await pendingOf(id)).find((row) => row.id === changeDay!.id)
    expect([edited?.startAt.toISOString(), edited?.endAt.toISOString()]).toEqual([
      '2026-03-29T00:15:00.000Z',
      '2026-03-29T01:00:00.000Z',
    ])
    const days = await slotsByDay(id, NUUK)
    expect(days.get('2026-03-27')).toEqual(['2026-03-28T01:15:00.000Z', '2026-03-28T01:45:00.000Z'])
    expect(days.get('2026-03-29')).toEqual(['2026-03-30T00:15:00.000Z', '2026-03-30T00:45:00.000Z'])
    const generated = await generatedSlots(id)
    for (const [start, end] of days.values())
      expect({ start, end }).toEqual({ start, end: generated.get(start) })
  })

  it('moves by the instants when the browser typed the slot in another zone', async () => {
    const id = await createNineAm('the gap slot from another zone')
    // 14:00Z is not where New York generates 02:30 on the 8th (07:00Z), so the
    // typed slot is ignored and the edit is an hour later, 10:00 for 60 minutes.
    await editChangeDay(id, {
      startAt: '2026-03-08T14:00:00.000Z',
      endAt: '2026-03-08T15:00:00.000Z',
      wallClockSlot: { startMinutes: 150, durationMin: 30 },
    })

    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    expect(series).toMatchObject({ startMinutes: 600, durationMin: 60 })
    const days = await slotsByDay(id)
    expect(days.get('2026-03-07')).toEqual(['2026-03-07T15:00:00.000Z', '2026-03-07T16:00:00.000Z'])
    expect(days.get('2026-03-08')).toEqual(['2026-03-08T14:00:00.000Z', '2026-03-08T15:00:00.000Z'])
    expect(days.get('2026-03-09')).toEqual(['2026-03-09T14:00:00.000Z', '2026-03-09T15:00:00.000Z'])
  })
})
