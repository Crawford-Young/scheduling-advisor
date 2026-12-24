import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// "All in series" from an older session, against a real Postgres. The dialog
// sends that session's whole details list, whose exercise block is the plan as
// it stood then. When the person did not touch that block, the series row and
// every target row keep their own exercise block and take the rest of the
// list; when they did, the list is written as sent. The rows are read back
// after every call. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq, sql, type SQL } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, users } from '@/db/schema'
import {
  MAX_DETAIL_BLOCKS,
  MAX_DETAILS_CHARS,
  MAX_NOTE_TEXT_LENGTH,
  detailBlocksSchema,
  findExerciseBlock,
  type DetailBlock,
  type ExerciseBlock,
  type NoteBlock,
} from '@/lib/schemas/detail-blocks'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { NOT_FOUND, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '61000000-0000-4000-8000-000000000061'
const OTHER = '62000000-0000-4000-8000-000000000062'
const MONDAY = 1
const WEDNESDAY = 3
const FRIDAY = 5
const DAYS_PER_WEEK = 7
const START_HOUR = 9
const MS_PER_HOUR = 3_600_000
const MS_PER_DAY = 24 * MS_PER_HOUR
/** The series row's UPDATE, at the head of the edit's batch. */
const SERIES_ROW_UPDATE = 'update "event_series"'

/** The plan of the old session every edit is made from. */
const OLD_HOLD = 30
/** The plan the series row holds now. */
const CURRENT_HOLD = 40
/** Each upcoming session's own plan: Monday, Wednesday, Friday, Monday. */
const UPCOMING_HOLDS = [40, 45, 50, 55]
const UPCOMING_DAYS = [0, 2, 4, 7]
const FRIDAY_INDEX = 2

const OLD_NOTE = 'Bring water'
const NEW_NOTE = 'Bring water and a towel'

function note(text: string): NoteBlock {
  return { id: 'n', kind: 'note', text, shared: false }
}

function plan(holdSec: number): ExerciseBlock {
  return {
    id: 'ex',
    kind: 'exercise',
    shared: false,
    plan: {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: [
            {
              id: 'plank',
              name: 'Plank',
              dose: { kind: 'hold', holds: 3, holdSec },
              cues: ['Brace'],
            },
          ],
        },
      ],
    },
  }
}

const list = (holdSec: number, text: string = OLD_NOTE): DetailBlock[] => [
  note(text),
  plan(holdSec),
]

/** What the dialog sends when only the note of the old session changed. */
const NOTE_EDIT = list(OLD_HOLD, NEW_NOTE)

/** 09:00 UTC on the first Monday at least a day ahead: every offset from it is upcoming. */
function nextMonday(): number {
  const day = new Date(Date.now() + MS_PER_DAY)
  const ahead = (MONDAY - day.getUTCDay() + DAYS_PER_WEEK) % DAYS_PER_WEEK
  return Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate() + ahead, START_HOUR)
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-keep@example.test', name: 'Owner', username: 'pg_keep' },
    { id: OTHER, email: 'pg-keep-2@example.test', name: 'Other', username: 'pg_keep_2' },
  ])
})

beforeEach(async () => {
  for (const userId of [OWNER, OTHER]) await db.delete(events).where(eq(events.userId, userId))
  for (const userId of [OWNER, OTHER]) {
    await db.delete(eventSeries).where(eq(eventSeries.userId, userId))
  }
})

afterEach(restoreFetch)

interface RowSeed {
  readonly startMs: number
  readonly details: DetailBlock[]
  readonly userId?: string
  readonly completed?: boolean
}

async function addRow(seriesId: string, row: RowSeed): Promise<string> {
  const [stored] = await db
    .insert(events)
    .values({
      userId: row.userId ?? OWNER,
      seriesId,
      title: 'Core session',
      startAt: new Date(row.startMs),
      endAt: new Date(row.startMs + MS_PER_HOUR),
      status: row.completed === true ? 'completed' : 'pending',
      details: row.details,
    })
    .returning({ id: events.id })
  return stored!.id
}

interface Seeded {
  readonly seriesId: string
  /** The completed session two weeks before the first upcoming one. */
  readonly old: string
  readonly upcoming: readonly string[]
  readonly firstMs: number
}

interface SeedOptions {
  readonly series?: DetailBlock[]
  readonly old?: DetailBlock[]
  /** Each upcoming session's list, in the order of UPCOMING_DAYS. */
  readonly upcoming?: readonly DetailBlock[][]
  readonly dayVariants?: DayVariant[]
}

async function seed(options: SeedOptions = {}): Promise<Seeded> {
  const {
    series = list(CURRENT_HOLD),
    old = list(OLD_HOLD),
    upcoming = UPCOMING_HOLDS.map((holdSec) => list(holdSec)),
    dayVariants = [],
  } = options
  const [stored] = await db
    .insert(eventSeries)
    .values({
      userId: OWNER,
      title: 'Core session',
      freq: 'weekly',
      weekdays: [MONDAY, WEDNESDAY, FRIDAY],
      startMinutes: START_HOUR * 60,
      durationMin: 60,
      timeZone: 'UTC',
      details: series,
      dayVariants,
    })
    .returning({ id: eventSeries.id })
  const seriesId = stored!.id
  const firstMs = nextMonday()
  const oldId = await addRow(seriesId, {
    startMs: firstMs - 2 * DAYS_PER_WEEK * MS_PER_DAY,
    details: old,
    completed: true,
  })
  const ids: string[] = []
  for (const [index, details] of upcoming.entries()) {
    ids.push(
      await addRow(seriesId, { startMs: firstMs + UPCOMING_DAYS[index]! * MS_PER_DAY, details }),
    )
  }
  return { seriesId, old: oldId, upcoming: ids, firstMs }
}

async function detailsOf(eventId: string): Promise<DetailBlock[]> {
  const [row] = await db
    .select({ details: events.details })
    .from(events)
    .where(eq(events.id, eventId))
  return [...row!.details]
}

const allDetails = (ids: readonly string[]): Promise<DetailBlock[][]> =>
  Promise.all(ids.map(detailsOf))

async function seriesOf(seriesId: string) {
  const [row] = await db
    .select({ details: eventSeries.details, dayVariants: eventSeries.dayVariants })
    .from(eventSeries)
    .where(eq(eventSeries.id, seriesId))
  return row!
}

/** Stores a raw value no typed insert would take, as an older or broken row holds it. */
async function storeRaw(eventId: string, value: unknown): Promise<void> {
  await db
    .update(events)
    .set({ details: sql`${JSON.stringify(value)}::jsonb` })
    .where(eq(events.id, eventId))
}

/** How long the in-flight progression holds its rows. */
const IN_FLIGHT_SECONDS = 2

/** Waits until this database runs a query that matches `active`. */
async function untilActivity(active: SQL): Promise<void> {
  await vi.waitFor(
    async () => {
      const { rows } = await db.execute(
        sql`select 1 from pg_stat_activity where datname = current_database() and state = 'active' and ${active}`,
      )
      expect(rows).toHaveLength(1)
    },
    { timeout: IN_FLIGHT_SECONDS * 1000, interval: 20 },
  )
}

const editAll = (eventId: string, details: DetailBlock[], options?: { unlessFixed: true }) =>
  updateSeriesOccurrencesFor(OWNER, { eventId, fields: { details } }, options)

/** The upcoming lists with their own plans and the new note. */
const KEPT = UPCOMING_HOLDS.map((holdSec) => list(holdSec, NEW_NOTE))

describe('"All in series" from an older session with its plan untouched', () => {
  it('gives every upcoming session and the series the new note, each on its own plan', async () => {
    const { seriesId, old, upcoming, firstMs } = await seed()
    // Fixed locks a session's time, not its details: it takes the note as today.
    await db.update(events).set({ fixed: true }).where(eq(events.id, upcoming[1]!))
    const done = await addRow(seriesId, {
      startMs: firstMs - DAYS_PER_WEEK * MS_PER_DAY,
      details: list(35),
      completed: true,
    })

    expect(await editAll(old, NOTE_EDIT)).toEqual({ data: { count: 1 + upcoming.length } })

    expect((await seriesOf(seriesId)).details).toEqual(list(CURRENT_HOLD, NEW_NOTE))
    expect(await allDetails(upcoming)).toEqual(KEPT)
    expect(await detailsOf(old)).toEqual(NOTE_EDIT)
    // Another completed session is no target: neither its plan nor its note moves.
    expect(await detailsOf(done)).toEqual(list(35))
  })

  it('does the same for a caller that refuses fixed rows (unlessFixed)', async () => {
    const { seriesId, old, upcoming } = await seed()

    expect(await editAll(old, NOTE_EDIT, { unlessFixed: true })).toEqual({
      data: { count: 1 + upcoming.length },
    })

    expect((await seriesOf(seriesId)).details).toEqual(list(CURRENT_HOLD, NEW_NOTE))
    expect(await allDetails(upcoming)).toEqual(KEPT)
  })

  it('keeps the plans when the same save also moves the time', async () => {
    const { seriesId, old, upcoming, firstMs } = await seed()
    const oldStart = firstMs - 2 * DAYS_PER_WEEK * MS_PER_DAY + MS_PER_HOUR

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: old,
      startAt: new Date(oldStart).toISOString(),
      endAt: new Date(oldStart + MS_PER_HOUR).toISOString(),
      fields: { details: NOTE_EDIT },
    })

    expect(result).toEqual({ data: { count: 1 + upcoming.length } })
    const [first] = await db
      .select({ startAt: events.startAt })
      .from(events)
      .where(eq(events.id, upcoming[0]!))
    expect(first!.startAt!.getTime()).toBe(firstMs + MS_PER_HOUR)
    expect((await seriesOf(seriesId)).details).toEqual(list(CURRENT_HOLD, NEW_NOTE))
    expect(await allDetails(upcoming)).toEqual(KEPT)
  })

  it("leaves a weekday's own details alone, on its variant and on its rows", async () => {
    const friday = list(20, 'Easy day')
    const { seriesId, old, upcoming } = await seed({
      upcoming: UPCOMING_HOLDS.map((holdSec, i) => (i === FRIDAY_INDEX ? friday : list(holdSec))),
      dayVariants: [{ weekday: FRIDAY, details: friday }],
    })

    expect(await editAll(old, NOTE_EDIT)).toHaveProperty('data')

    const series = await seriesOf(seriesId)
    expect(series.dayVariants).toEqual([{ weekday: FRIDAY, details: friday }])
    expect(series.details).toEqual(list(CURRENT_HOLD, NEW_NOTE))
    expect(await allDetails(upcoming)).toEqual(
      KEPT.map((kept, i) => (i === FRIDAY_INDEX ? friday : kept)),
    )
  })

  it("never spreads a lighter weekday's plan from an edit made on that weekday", async () => {
    const friday = list(20)
    const { seriesId, upcoming } = await seed({
      upcoming: UPCOMING_HOLDS.map((holdSec, i) => (i === FRIDAY_INDEX ? friday : list(holdSec))),
      dayVariants: [{ weekday: FRIDAY, details: friday }],
    })

    expect(await editAll(upcoming[FRIDAY_INDEX]!, list(20, NEW_NOTE))).toHaveProperty('data')

    const series = await seriesOf(seriesId)
    expect(series.details).toEqual(list(CURRENT_HOLD, NEW_NOTE))
    expect(findExerciseBlock(series.dayVariants[0]!.details!)).toEqual(plan(20))
    const plans = (await allDetails(upcoming)).map(findExerciseBlock)
    expect(plans).toEqual([plan(40), plan(45), plan(20), plan(55)])
  })

  it('adds no plan to a session or a series that has none', async () => {
    const { seriesId, old, upcoming } = await seed({
      series: [note(OLD_NOTE)],
      upcoming: [[note(OLD_NOTE)], list(45), []],
    })

    expect(await editAll(old, NOTE_EDIT)).toHaveProperty('data')

    expect((await seriesOf(seriesId)).details).toEqual([note(NEW_NOTE)])
    expect(await allDetails(upcoming)).toEqual([
      [note(NEW_NOTE)],
      list(45, NEW_NOTE),
      [note(NEW_NOTE)],
    ])
  })

  it('puts each own plan where the sent list has its plan', async () => {
    const { seriesId, old, upcoming } = await seed()
    const link: DetailBlock = {
      id: 'l',
      kind: 'link',
      label: 'Route map',
      url: 'https://example.test/map',
      shared: false,
    }

    // The person moved the plan to the front and added a link: the plan itself is untouched.
    expect(await editAll(old, [plan(OLD_HOLD), note(OLD_NOTE), link])).toHaveProperty('data')

    const placed = (holdSec: number): DetailBlock[] => [plan(holdSec), note(OLD_NOTE), link]
    expect((await seriesOf(seriesId)).details).toEqual(placed(CURRENT_HOLD))
    expect(await allDetails(upcoming)).toEqual(UPCOMING_HOLDS.map(placed))
  })

  it('takes no plan away when the edited session has none and none is sent', async () => {
    const { seriesId, old, upcoming } = await seed({ old: [note(OLD_NOTE)] })

    expect(await editAll(old, [note(NEW_NOTE)])).toHaveProperty('data')

    // Where the kept plan stands is open: the sent list has no place for it.
    const lists = [(await seriesOf(seriesId)).details, ...(await allDetails(upcoming))]
    expect(lists.map(findExerciseBlock)).toEqual([CURRENT_HOLD, ...UPCOMING_HOLDS].map(plan))
    for (const stored of lists) expect(stored).toContainEqual(note(NEW_NOTE))
  })

  it('keeps the plans a progression wrote between the read and the write', async () => {
    const { seriesId, old, upcoming } = await seed()
    const moved = [60, 65, 70, 75]
    const ran = justBefore(SERIES_ROW_UPDATE, async () => {
      await db
        .update(eventSeries)
        .set({ details: list(60) })
        .where(eq(eventSeries.id, seriesId))
      for (const [index, id] of upcoming.entries()) {
        await db
          .update(events)
          .set({ details: list(moved[index]!) })
          .where(eq(events.id, id))
      }
    })

    // The edit may land beside it or be refused, but never puts an older plan back.
    await editAll(old, NOTE_EDIT)

    expect(ran()).toBe(true)
    expect(findExerciseBlock((await seriesOf(seriesId)).details)).toEqual(plan(60))
    expect((await allDetails(upcoming)).map(findExerciseBlock)).toEqual(moved.map(plan))
  })
})

describe('"All in series" and what the edited session has stored', () => {
  it('reads a block stored before the Shared flag existed as the block the dialog sends', async () => {
    const { seriesId, old, upcoming } = await seed()
    const { plan: storedPlan } = plan(OLD_HOLD)
    await storeRaw(old, [note(OLD_NOTE), { id: 'ex', kind: 'exercise', plan: storedPlan }])

    expect(await editAll(old, NOTE_EDIT)).toHaveProperty('data')

    expect((await seriesOf(seriesId)).details).toEqual(list(CURRENT_HOLD, NEW_NOTE))
    expect(await allDetails(upcoming)).toEqual(KEPT)
  })

  it('reads a plan whose broken diagram the page dropped as untouched', async () => {
    const { seriesId, old, upcoming } = await seed()
    const stored = plan(OLD_HOLD)
    const [route] = stored.plan.routes
    const items = route!.items.map((item) => ({ ...item, diagram: { broken: true } }))
    await storeRaw(old, [note(OLD_NOTE), { ...stored, plan: { routes: [{ ...route, items }] } }])

    expect(await editAll(old, NOTE_EDIT)).toHaveProperty('data')

    expect((await seriesOf(seriesId)).details).toEqual(list(CURRENT_HOLD, NEW_NOTE))
    expect(await allDetails(upcoming)).toEqual(KEPT)
  })

  it('takes no plan away when the edited list cannot be read: the dialog showed it empty', async () => {
    const { seriesId, old, upcoming } = await seed()
    await storeRaw(old, [{ id: 'ex', kind: 'exercise', plan: 'broken' }])

    expect(await editAll(old, [note(NEW_NOTE)])).toHaveProperty('data')

    const lists = [(await seriesOf(seriesId)).details, ...(await allDetails(upcoming))]
    expect(lists.map(findExerciseBlock)).toEqual([CURRENT_HOLD, ...UPCOMING_HOLDS].map(plan))
  })

  it.each([
    ['a value that is no list', { broken: true }],
    ['a list with a broken plan', [{ id: 'ex', kind: 'exercise', plan: 'broken' }]],
  ])('saves the other sessions beside one storing %s', async (_name, broken) => {
    const { seriesId, old, upcoming } = await seed()
    const [bad, ...others] = upcoming
    await storeRaw(bad!, broken)

    expect(await editAll(old, NOTE_EDIT)).toHaveProperty('data')

    expect((await seriesOf(seriesId)).details).toEqual(list(CURRENT_HOLD, NEW_NOTE))
    expect(await allDetails(others)).toEqual(KEPT.slice(1))
  })
})

/** `list(holdSec, text)` with its item marked as set by hand. */
function markedList(holdSec: number, text: string = OLD_NOTE): DetailBlock[] {
  const block = plan(holdSec)
  const routes = block.plan.routes.map((route) => ({
    ...route,
    items: route.items.map((item) => ({ ...item, edited: true as const })),
  }))
  return [note(text), { ...block, plan: { routes } }]
}

describe('"All in series" when the person changed the plan', () => {
  it.each([
    ['changed', list(OLD_HOLD), list(33, NEW_NOTE), markedList(33, NEW_NOTE)],
    ['removed', list(OLD_HOLD), [note(NEW_NOTE)], [note(NEW_NOTE)]],
    ['added', [note(OLD_NOTE)], list(33, NEW_NOTE), markedList(33, NEW_NOTE)],
  ])(
    'writes the sent list to every session, and marks it on the series, when the plan was %s',
    async (_name, stored, sent, onSeries) => {
      const { seriesId, old, upcoming } = await seed({ old: stored })

      expect(await editAll(old, sent)).toEqual({ data: { count: 1 + upcoming.length } })

      expect((await seriesOf(seriesId)).details).toEqual(onSeries)
      expect(await allDetails([old, ...upcoming])).toEqual([old, ...upcoming].map(() => sent))
    },
  )

  it('leaves no mark on any session, not even one it had or one that was sent', async () => {
    const { seriesId, old, upcoming } = await seed({
      old: markedList(OLD_HOLD),
      upcoming: UPCOMING_HOLDS.map((holdSec) => markedList(holdSec)),
    })

    expect(await editAll(old, markedList(33))).toHaveProperty('data')

    expect((await seriesOf(seriesId)).details).toEqual(markedList(33))
    expect(await allDetails([old, ...upcoming])).toEqual([old, ...upcoming].map(() => list(33)))
  })

  it.each([
    ['no mark', list(CURRENT_HOLD)],
    ['its mark', markedList(CURRENT_HOLD)],
  ])('keeps %s on a series item the new plan does not change', async (_name, series) => {
    const { seriesId, old } = await seed({ series })

    expect(await editAll(old, list(CURRENT_HOLD))).toHaveProperty('data')

    expect((await seriesOf(seriesId)).details).toEqual(series)
    expect(await detailsOf(old)).toEqual(list(CURRENT_HOLD))
  })

  it("leaves a weekday's own plan and its marks alone", async () => {
    const dayVariants = [{ weekday: FRIDAY, details: markedList(20) }]
    const { seriesId, old, upcoming } = await seed({
      dayVariants,
      upcoming: [list(40), list(45), markedList(25), list(55)],
    })

    expect(await editAll(old, list(33))).toHaveProperty('data')

    const series = await seriesOf(seriesId)
    expect(series.details).toEqual(markedList(33))
    expect(series.dayVariants).toEqual(dayVariants)
    expect(await detailsOf(upcoming[FRIDAY_INDEX]!)).toEqual(markedList(25))
  })

  it('leaves every details list alone when the save carries none', async () => {
    const { seriesId, old, upcoming } = await seed()

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: old,
      fields: { title: 'Core and balance' },
    })

    expect(result).toEqual({ data: { count: 1 + upcoming.length } })
    expect((await seriesOf(seriesId)).details).toEqual(list(CURRENT_HOLD))
    expect(await allDetails([old, ...upcoming])).toEqual(
      [OLD_HOLD, ...UPCOMING_HOLDS].map((holdSec) => list(holdSec)),
    )
  })
})

describe('"All in series" with an untouched plan and marks', () => {
  it('keeps every plan with its own marks when the sent plan differs only in marks', async () => {
    const { seriesId, old, upcoming } = await seed({
      series: markedList(CURRENT_HOLD),
      old: markedList(OLD_HOLD),
      upcoming: [list(40), markedList(45), list(50), markedList(55)],
    })

    expect(await editAll(old, NOTE_EDIT)).toHaveProperty('data')

    expect((await seriesOf(seriesId)).details).toEqual(markedList(CURRENT_HOLD, NEW_NOTE))
    expect(await allDetails([old, ...upcoming])).toEqual([
      markedList(OLD_HOLD, NEW_NOTE),
      list(40, NEW_NOTE),
      markedList(45, NEW_NOTE),
      list(50, NEW_NOTE),
      markedList(55, NEW_NOTE),
    ])
  })

  it('stores no mark that only the caller sent', async () => {
    const { seriesId, old, upcoming } = await seed()

    expect(await editAll(old, markedList(OLD_HOLD, NEW_NOTE))).toHaveProperty('data')

    expect((await seriesOf(seriesId)).details).toEqual(list(CURRENT_HOLD, NEW_NOTE))
    expect(await allDetails([old, ...upcoming])).toEqual([NOTE_EDIT, ...KEPT])
  })
})

describe('"All in series" when a kept plan does not simply fit the sent list', () => {
  /** The most notes a list can hold, so no plan fits beside them. */
  const fullOfNotes: DetailBlock[] = Array.from({ length: MAX_DETAIL_BLOCKS }, (_, index) => ({
    ...note(`Note ${index}`),
    id: `n${index}`,
  }))

  it('gives a kept plan a new id when another sent block already has its id', async () => {
    const taken: DetailBlock[] = [
      { ...note(NEW_NOTE), id: 'ex' },
      { ...plan(OLD_HOLD), id: 'p' },
    ]
    const { seriesId, old, upcoming } = await seed({
      old: [
        { ...note(OLD_NOTE), id: 'ex' },
        { ...plan(OLD_HOLD), id: 'p' },
      ],
    })

    expect(await editAll(old, taken)).toEqual({ data: { count: 1 + upcoming.length } })

    const lists = [(await seriesOf(seriesId)).details, ...(await allDetails(upcoming))]
    for (const [index, holdSec] of [CURRENT_HOLD, ...UPCOMING_HOLDS].entries()) {
      const stored = lists[index]!
      expect(stored).toEqual([taken[0], { ...plan(holdSec), id: expect.any(String) }])
      // The schema refuses a list with one id twice.
      expect(detailBlocksSchema.safeParse(stored).success).toBe(true)
    }
    expect(await detailsOf(old)).toEqual(taken)
  })

  it('leaves a list whole when its plan would be one block too many', async () => {
    const { seriesId, old, upcoming } = await seed({
      old: [note(OLD_NOTE)],
      upcoming: [list(40), [note(OLD_NOTE)]],
    })

    expect(await editAll(old, fullOfNotes)).toEqual({ data: { count: 1 + upcoming.length } })

    expect((await seriesOf(seriesId)).details).toEqual(list(CURRENT_HOLD))
    expect(await allDetails([old, ...upcoming])).toEqual([fullOfNotes, list(40), fullOfNotes])
  })

  it('leaves a list whole when its plan would take it over the size limit', async () => {
    const heavy: DetailBlock[] = [plan(OLD_HOLD), note('a'.repeat(MAX_NOTE_TEXT_LENGTH))]
    // Under the limit by less than the note; the key is made up, only its size matters.
    const big = { ...plan(40), padding: 'a'.repeat(MAX_DETAILS_CHARS - MAX_NOTE_TEXT_LENGTH) }
    const { old, upcoming } = await seed({ upcoming: [list(40), list(45)] })
    await storeRaw(upcoming[0]!, [note(OLD_NOTE), big])

    expect(await editAll(old, heavy)).toEqual({ data: { count: 1 + upcoming.length } })

    expect(await allDetails(upcoming)).toEqual([
      [note(OLD_NOTE), big],
      [plan(45), heavy[1]],
    ])
  })

  it('writes the sent list over an edited list that cannot be read', async () => {
    const { old } = await seed()
    await storeRaw(old, [{ kind: 'unknown' }])

    expect(await editAll(old, [note(NEW_NOTE)])).toMatchObject({ data: {} })

    expect(await detailsOf(old)).toEqual([note(NEW_NOTE)])
  })
})

describe('"All in series" and a progression still in flight', () => {
  it('keeps the plans a progression commits while the edit waits for its rows', async () => {
    const { seriesId, old, upcoming } = await seed()
    const moved = 60
    const inFlight = db.batch([
      db
        .update(eventSeries)
        .set({ details: list(moved) })
        .where(eq(eventSeries.id, seriesId)),
      db
        .update(events)
        .set({ details: list(moved) })
        .where(eq(events.id, upcoming[0]!)),
      db.execute(sql`select pg_sleep(${IN_FLIGHT_SECONDS})`),
    ])
    await untilActivity(sql`ltrim(query) like 'select pg_sleep(%'`)

    const editing = editAll(old, NOTE_EDIT)
    await untilActivity(
      sql`wait_event_type = 'Lock' and ltrim(query) like ${`${SERIES_ROW_UPDATE}%`}`,
    )
    expect(await editing).toEqual({ data: { count: 1 + upcoming.length } })
    await inFlight

    expect((await seriesOf(seriesId)).details).toEqual(list(moved, NEW_NOTE))
    expect(await allDetails(upcoming)).toEqual(
      [moved, ...UPCOMING_HOLDS.slice(1)].map((holdSec) => list(holdSec, NEW_NOTE)),
    )
  })
})

describe('"All in series" and other users', () => {
  it("never reads or writes another user's session", async () => {
    const { seriesId, old, upcoming, firstMs } = await seed()
    // A row no write of the app makes: another user's, pointing at this series.
    const foreign = await addRow(seriesId, {
      startMs: firstMs + MS_PER_DAY,
      details: list(OLD_HOLD, 'Not yours'),
      userId: OTHER,
    })

    // Its stored plan equals the one sent, and still answers as no session at all.
    expect(await editAll(foreign, NOTE_EDIT)).toEqual({ error: NOT_FOUND })
    expect((await seriesOf(seriesId)).details).toEqual(list(CURRENT_HOLD))

    expect(await editAll(old, NOTE_EDIT)).toEqual({ data: { count: 1 + upcoming.length } })
    expect(await detailsOf(foreign)).toEqual(list(OLD_HOLD, 'Not yours'))
  })
})
