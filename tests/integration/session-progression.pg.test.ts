import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// A session check-in moves the current plan of its series, on the series row
// and on its upcoming sessions, against a real Postgres and through the real
// `saveCheckInChanges`. The series runs Monday, Wednesday and Friday at 09:00 Auckland
// time, the evening before in UTC, so a weekday read in the wrong zone is the
// wrong day. Every save plays at the session's own time (only `Date` is faked).

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
// The cookie of a request, which there is none of here.
vi.mock('@/server/viewer-zone', () => ({ getViewerTimeZone: async () => 'UTC' }))
vi.mock('@/lib/redis', () => ({ ratelimit: { limit: async () => ({ success: true }) } }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), info: vi.fn(), warn: vi.fn() } }))

import { and, asc, eq, gt, sql } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { checkIns, events, eventSeries, seriesMerges, users } from '@/db/schema'
import { type CheckInItemChange, everyChange } from '@/lib/check-in-merge'
import { wholeEventResults } from '@/lib/day-check-in'
import { logger } from '@/lib/logger'
import { SERIES_CHANGED } from '@/lib/refusals'
import {
  detailBlocksSchema,
  MAX_DETAILS_CHARS,
  type DetailBlock,
} from '@/lib/schemas/detail-blocks'
import { PUSH_UP_DIAGRAM } from '@/lib/schemas/exercise-diagram.fixtures'
import type { DayVariant, SeriesSlot } from '@/lib/schemas/series-variants'
import type { CheckInResult, CheckInResults, SessionItem } from '@/lib/schemas/session-plan'
import { saveCheckInChanges } from '@/server/actions/check-ins'
import { updateEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { addToSeriesFor } from '@/server/core/series-added'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  mergeSeriesFor,
  SERIES_MERGE_UNDO_CLOSED,
  SERIES_MERGE_UNDO_MOVED,
  undoSeriesMergeFor,
} from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'
import { betweenReads, justBefore, recordSql, restoreFetch, statementsOf } from './support/race'

const OWNER = '51000000-0000-4000-8000-000000000051'
const OTHER = '52000000-0000-4000-8000-000000000052'
const ZONE = 'Pacific/Auckland'
const MONDAY = 1
const WEDNESDAY = 3
const FRIDAY = 5
const MS_PER_MINUTE = 60_000
const MS_PER_HOUR = 60 * MS_PER_MINUTE
const MS_PER_DAY = 24 * MS_PER_HOUR
/** Monday 4 January 2027, 09:00 in Auckland. */
const FIRST_MONDAY = Date.UTC(2027, 0, 3, 20)
const LONG_AGO = new Date('2026-01-01T00:00:00Z')
/** Day offsets of three weeks of Monday, Wednesday and Friday sessions. */
const DAYS = [0, 2, 4, 7, 9, 11, 14, 16, 18]

/** How the writes of the progression begin. */
const SERIES_WRITE = 'update "event_series"'
const SESSION_WRITE = 'update "events" set "details"'
/** The two reads of the progression, sent side by side once the root is found. */
const isSeriesRead = (statement: string): boolean =>
  statement.startsWith('select') && statement.includes('"day_variants"')
const isSessionsRead = (statement: string): boolean =>
  statement.startsWith('select') && statement.includes('from "events" left join "check_ins"')
/** How the guard begins in the batch that undoes a merge. */
const UNDO_WRITE = 'with "claimed"'

interface Plan {
  readonly plank: number
  /** The plank of the second route. */
  readonly alt: number
  readonly press: string
  readonly extra: readonly SessionItem[]
}

function plankItem(holdSec: number): SessionItem {
  return {
    id: 'plank',
    name: 'Plank',
    dose: { kind: 'hold', holds: 3, holdSec },
    cues: ['Brace'],
  }
}

function pressItem(weight: string): SessionItem {
  return {
    id: 'press',
    name: 'Floor press',
    dose: { kind: 'sets', sets: 2, repsMin: 8, repsMax: 10, restSec: 60, weight },
    cues: [],
  }
}

/** `list` with these items of the main route set by a person's hand. */
function marked(list: DetailBlock[], ...itemIds: readonly string[]): DetailBlock[] {
  for (const id of itemIds) Object.assign(itemIn(list, id), { edited: true })
  return list
}

/** A note beside the plan, and a second route that reuses an item id. */
function details(overrides: Partial<Plan> = {}): DetailBlock[] {
  const { plank = 30, press = '20 lb', alt = 30, extra = [] } = overrides
  return [
    { id: 'n', kind: 'note', text: 'Bring water', shared: false },
    {
      id: 'ex',
      kind: 'exercise',
      shared: false,
      plan: {
        routes: [
          { id: 'main', name: 'Main', items: [plankItem(plank), pressItem(press), ...extra] },
          { id: 'alt', name: 'Alternative', items: [plankItem(alt)] },
        ],
      },
    },
  ]
}

beforeAll(async () => {
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-prog@example.test', name: 'Owner', username: 'pg_prog' },
    { id: OTHER, email: 'pg-prog-2@example.test', name: 'Other', username: 'pg_prog_2' },
  ])
})

beforeEach(async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  vi.mocked(logger.error).mockClear()
  for (const userId of [OWNER, OTHER]) {
    await db.delete(checkIns).where(eq(checkIns.userId, userId))
    await db.delete(seriesMerges).where(eq(seriesMerges.userId, userId))
    await db.delete(events).where(eq(events.userId, userId))
    await db.update(eventSeries).set({ mergedIntoId: null }).where(eq(eventSeries.userId, userId))
    await db.delete(eventSeries).where(eq(eventSeries.userId, userId))
  }
})

afterEach(() => {
  restoreFetch()
  vi.useRealTimers()
})

interface SeriesSeed {
  readonly template?: DetailBlock[]
  /** Friday's own plan, on its day variant and its rows. */
  readonly friday?: DetailBlock[]
  readonly dayVariants?: readonly DayVariant[]
  readonly timeZone?: string | null
  readonly durationMin?: number
  readonly weekdays?: number[]
  readonly startMinutes?: number
  readonly slots?: readonly SeriesSlot[]
  readonly userId?: string
}

interface Seeded {
  readonly seriesId: string
  /** One event id per entry of DAYS, in order. */
  readonly ids: readonly string[]
}

const startOf = (day: number): Date => new Date(FIRST_MONDAY + day * MS_PER_DAY)

async function addRow(
  seriesId: string | null,
  startAt: Date,
  rowDetails: DetailBlock[],
  extra: {
    readonly userId?: string
    readonly status?: 'pending' | 'completed'
    readonly slot?: number
  } = {},
): Promise<string> {
  const [row] = await db
    .insert(events)
    .values({
      userId: extra.userId ?? OWNER,
      seriesId,
      seriesSlot: extra.slot ?? 0,
      title: 'Gym',
      startAt,
      endAt: new Date(startAt.getTime() + MS_PER_HOUR),
      status: extra.status ?? 'pending',
      details: rowDetails,
      createdAt: LONG_AGO,
      updatedAt: LONG_AGO,
    })
    .returning({ id: events.id })
  return row!.id
}

async function addSeries(options: SeriesSeed = {}): Promise<string> {
  const { template = details(), friday, userId = OWNER } = options
  const ownFriday = friday === undefined ? [] : [{ weekday: FRIDAY, details: friday }]
  const [series] = await db
    .insert(eventSeries)
    .values({
      userId,
      title: 'Gym',
      freq: 'weekly',
      weekdays: options.weekdays ?? [MONDAY, WEDNESDAY, FRIDAY],
      startMinutes: options.startMinutes ?? 9 * 60,
      durationMin: options.durationMin ?? 60,
      timeZone: options.timeZone === undefined ? ZONE : options.timeZone,
      details: template,
      dayVariants: options.dayVariants ?? ownFriday,
      slots: options.slots ?? [],
      // The seeded rows are generated: a sweep adds only what comes after them.
      generatedThrough: startOf(DAYS.at(-1)!),
      createdAt: LONG_AGO,
      updatedAt: LONG_AGO,
    })
    .returning({ id: eventSeries.id })
  return series!.id
}

async function seed(options: SeriesSeed = {}): Promise<Seeded> {
  const { template = details(), friday = template, userId = OWNER } = options
  const seriesId = await addSeries(options)
  const ids: string[] = []
  for (const [index, day] of DAYS.entries()) {
    ids.push(await addRow(seriesId, startOf(day), isFriday(index) ? friday : template, { userId }))
  }
  return { seriesId, ids }
}

/** Whether the seeded row at this index of DAYS is a Friday. */
const isFriday = (index: number): boolean => index % 3 === 2
const fridays = (ids: readonly string[]) => ids.filter((_id, index) => isFriday(index))
const others = (ids: readonly string[]) => ids.slice(1).filter((_id, i) => !isFriday(i + 1))

const setPlan = (id: string, plan: Partial<Plan>) =>
  db
    .update(events)
    .set({ details: details(plan) })
    .where(eq(events.id, id))

/** A person changes the plan of this session alone. */
async function editSession(id: string, list: DetailBlock[]): Promise<void> {
  expect(await updateEventFor(OWNER, { id, details: list })).toHaveProperty('data')
}

/** A person changes the plan of the series on the Events page. */
async function editSeries(id: string, list: DetailBlock[]): Promise<void> {
  expect(await updateSeriesFor(OWNER, { id, details: list })).toHaveProperty('data')
}

const dragTo = (id: string, startAt: Date) =>
  db.update(events).set({ startAt }).where(eq(events.id, id))

async function rowOf(id: string) {
  const [row] = await db.select().from(events).where(eq(events.id, id))
  return row!
}

function itemsOf(rowDetails: readonly DetailBlock[], routeId = 'main'): readonly SessionItem[] {
  const block = rowDetails.find((b) => b.kind === 'exercise')
  if (block?.kind !== 'exercise') throw new Error('no exercise block')
  return block.plan.routes.find((r) => r.id === routeId)!.items
}

async function itemOf(eventId: string, itemId: string, routeId = 'main'): Promise<SessionItem> {
  const row = await rowOf(eventId)
  return itemIn(row.details, itemId, routeId)
}

function itemIn(rowDetails: readonly DetailBlock[], itemId: string, routeId = 'main'): SessionItem {
  return itemsOf(rowDetails, routeId).find((i) => i.id === itemId)!
}

function plankIn(rowDetails: readonly DetailBlock[], routeId = 'main'): number {
  const { dose } = itemIn(rowDetails, 'plank', routeId)
  if (dose.kind !== 'hold') throw new Error('not a hold')
  return dose.holdSec
}

function pressIn(rowDetails: readonly DetailBlock[]): string | undefined {
  const { dose } = itemIn(rowDetails, 'press')
  if (dose.kind !== 'sets') throw new Error('not sets')
  return dose.weight
}

const plankOf = async (eventId: string): Promise<number> => plankIn((await rowOf(eventId)).details)
const pressOf = async (eventId: string) => pressIn((await rowOf(eventId)).details)
const altOf = async (eventId: string): Promise<number> =>
  plankIn((await rowOf(eventId)).details, 'alt')

async function seriesOf(seriesId: string) {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  return row!
}

/** The plan the series row holds now, and Friday's own. */
async function templateOf(seriesId: string): Promise<readonly DetailBlock[]> {
  return (await seriesOf(seriesId)).details
}
async function fridayOf(seriesId: string): Promise<readonly DetailBlock[]> {
  return (await seriesOf(seriesId)).dayVariants.find((v) => v.weekday === FRIDAY)!.details!
}

/** The ids of the series' sessions after `start`, oldest first. */
async function idsAfter(seriesId: string, start: Date): Promise<string[]> {
  const rows = await db
    .select({ id: events.id })
    .from(events)
    .where(and(eq(events.seriesId, seriesId), gt(events.startAt, start)))
    .orderBy(asc(events.startAt))
  return rows.map(({ id }) => id)
}

const planks = (ids: readonly string[]): Promise<number[]> => Promise.all(ids.map(plankOf))
const presses = (ids: readonly string[]): Promise<(string | undefined)[]> =>
  Promise.all(ids.map(pressOf))

/** Every row but the one checked in, with every series: "nothing was written". */
async function snapshot(but: string) {
  const [rows, series] = await Promise.all([
    db
      .select({ id: events.id, details: events.details, updatedAt: events.updatedAt })
      .from(events)
      .orderBy(asc(events.id)),
    db.select().from(eventSeries).orderBy(asc(eventSeries.id)),
  ])
  return { rows: rows.filter(({ id }) => id !== but), series }
}

const plankDone = (holdSec: number): CheckInResult => ({
  itemId: 'plank',
  status: 'done',
  actual: { kind: 'hold', holdSec: [holdSec, holdSec, holdSec] },
})
const pressDone = (rep: number, weight = '20 lb'): CheckInResult => ({
  itemId: 'press',
  status: 'done',
  actual: { kind: 'sets', reps: [rep, rep], weight },
})
const MET: CheckInResults = [plankDone(30), pressDone(10)]
const MISSED: CheckInResults = [plankDone(10), pressDone(4)]
const SKIPPED: CheckInResults = [
  { itemId: 'plank', status: 'skipped' },
  { itemId: 'press', status: 'skipped' },
]

/** Both items done, with no amounts typed. */
const DONE: CheckInResults = [
  { itemId: 'plank', status: 'done' },
  { itemId: 'press', status: 'done' },
]

const pushDone = (rep: number): CheckInResult => ({
  itemId: 'push',
  status: 'done',
  actual: { kind: 'sets', reps: [rep, rep] },
})

/** Only `Date` stands still, at `at`: the driver and the shim keep their timers. */
function playAt(at: Date): void {
  vi.useFakeTimers({ toFake: ['Date'], now: at })
}

/** Answers once another connection waits on `event`; throws when none ever does. */
async function untilWaiting(event: 'PgSleep' | 'transactionid'): Promise<void> {
  const ATTEMPTS = 40
  const POLL_MS = 20
  for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
    const { rows } = await db.execute(
      sql`select 1 from pg_stat_activity where wait_event = ${event} and datname = current_database()`,
    )
    if (rows.length > 0) return
    await new Promise((resolve) => setTimeout(resolve, POLL_MS))
  }
  throw new Error(`no connection ever waited on ${event}`)
}

interface SaveOptions {
  readonly routeId?: string
  /** When the save is made: an hour after the session's start unless told. */
  readonly at?: Date
  /** The progression is made to fail: the save still succeeds and it is logged. */
  readonly progressionFails?: boolean
  /** The fields changed on the page: all of them unless told. */
  readonly changed?: readonly CheckInItemChange[]
}

/** The person saves this session's check-in. A progression that fails on the quiet fails the test. */
async function save(
  eventId: string,
  results: CheckInResults,
  options: SaveOptions = {},
): Promise<void> {
  const { startAt } = await rowOf(eventId)
  playAt(options.at ?? new Date(startAt!.getTime() + MS_PER_HOUR))
  const { routeId = 'main', progressionFails = false, changed = everyChange(results) } = options
  expect(
    await saveCheckInChanges({ eventId, routeId, routeChanged: true, results, changed }),
  ).toHaveProperty('data')
  expect(vi.mocked(logger.error).mock.calls.length > 0).toBe(progressionFails)
  vi.mocked(logger.error).mockClear()
}

/** A check-in as another save left it, without playing its own progression. */
function plantCheckIn(
  { seriesId, ids }: Seeded,
  index: number,
  results: CheckInResults,
  routeId: string | null = 'main',
) {
  const occurredAt = startOf(DAYS[index]!)
  return db
    .insert(checkIns)
    .values({ userId: OWNER, eventId: ids[index]!, seriesId, routeId, occurredAt, results })
}

/** The next request holding a write of this start fails before it reaches Postgres. */
function failOnce(statement: string): () => boolean {
  const plain = globalThis.fetch
  let failed = false
  globalThis.fetch = async (request, init) => {
    if (statementsOf(init).some((text) => text.startsWith(statement))) {
      globalThis.fetch = plain
      failed = true
      throw new Error('the connection dropped')
    }
    return plain(request, init)
  }
  return () => failed
}

const isPlanWrite = (text: string): boolean =>
  text.startsWith(SERIES_WRITE) || text.startsWith(SESSION_WRITE)

const PUSH_UP: SessionItem = {
  id: 'push',
  name: 'Push-up',
  dose: { kind: 'sets', sets: 2, repsMin: 8, repsMax: 10, restSec: 60 },
  cues: ['Old cue'],
  diagram: PUSH_UP_DIAGRAM,
}

describe('an event added to the series', () => {
  it('keeps its plan when a session moves the series on, and moves nothing itself', async () => {
    const { seriesId, ids } = await seed()
    const early = await addRow(null, startOf(1), details())
    const late = await addRow(null, startOf(8), details())
    playAt(startOf(0))
    expect(await addToSeriesFor(OWNER, { seriesId, eventIds: [early, late] })).toHaveProperty(
      'data',
    )

    const before = [await rowOf(early), await rowOf(late)]
    await save(ids[0]!, MET)
    expect(await plankOf(ids[1]!)).toBeGreaterThan(30)
    expect([await rowOf(early), await rowOf(late)]).toEqual(before)

    const moved = await snapshot(early)
    await save(early, MET)
    expect(await snapshot(early)).toEqual(moved)
  })
})

describe('session progression on Postgres', () => {
  it('moves the plan of the series and of every upcoming session, and nothing else', async () => {
    const { seriesId, ids } = await seed()
    const [first, ...rest] = ids
    const before = await seriesOf(seriesId)

    await save(first!, MET)

    const moved = details({ plank: 33, press: '22.5 lb' })
    for (const id of rest) {
      const row = await rowOf(id)
      expect(row.details).toEqual(moved)
      // Not a person's edit: the Google import reads a newer stamp as one.
      expect(row.updatedAt).toEqual(LONG_AGO)
    }
    expect((await rowOf(first!)).details).toEqual(details())
    const after = await seriesOf(seriesId)
    expect(after).toEqual({ ...before, details: moved, updatedAt: after.updatedAt })
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime())
  })

  it('saving the same check-in again moves nothing and sends no plan write', async () => {
    const { seriesId, ids } = await seed()
    const [first, ...rest] = ids
    const firstSent = recordSql()
    await save(first!, MET)
    restoreFetch()
    // The control: the first save wrote the series, then the sessions.
    const writes = firstSent.filter(isPlanWrite)
    expect(writes[0]).toMatch(/^update "event_series"/)
    expect(writes.length).toBeGreaterThan(1)
    const after = await snapshot(first!)

    const secondSent = recordSql()
    await save(first!, MET)

    expect(secondSent.length).toBeGreaterThan(0)
    expect(secondSent.filter(isPlanWrite)).toEqual([])
    expect(await snapshot(first!)).toEqual(after)
    expect(await planks(rest)).toEqual(rest.map(() => 33))
    expect(plankIn(await templateOf(seriesId))).toBe(33)
  })

  it("a check-in corrected to a miss is worked out again from this session's plan", async () => {
    const { seriesId, ids } = await seed()
    const [first, ...rest] = ids
    await save(first!, MET)
    expect(await planks(rest)).toEqual(rest.map(() => 33))

    await save(first!, MISSED)

    expect(await planks(rest)).toEqual(rest.map(() => 27))
    expect(await presses(rest)).toEqual(rest.map(() => '17.5 lb'))
    expect(await templateOf(seriesId)).toEqual(details({ plank: 27, press: '17.5 lb' }))
  })

  it('a page with older results that saves a note keeps the step of the stored ones', async () => {
    const { seriesId, ids } = await seed()
    const [first, ...rest] = ids
    await save(first!, MISSED)
    await save(first!, MET)
    expect(await planks(rest)).toEqual(rest.map(() => 33))

    const noted = MISSED.map((result) => ({ ...result, note: 'Felt easy' }))
    const changed = noted.map(({ itemId }) => ({ itemId, fields: ['note'] }))
    await save(first!, noted, { changed })

    expect(await planks(rest)).toEqual(rest.map(() => 33))
    expect(await presses(rest)).toEqual(rest.map(() => '22.5 lb'))
    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))
  })

  it('a check-in corrected to skipped takes the step back', async () => {
    const { seriesId, ids } = await seed()
    const [first, ...rest] = ids
    await save(first!, MET)
    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))

    await save(first!, SKIPPED)

    for (const id of rest) expect((await rowOf(id)).details).toEqual(details())
    expect(await templateOf(seriesId)).toEqual(details())
  })

  it.each<[string, CheckInResults]>([
    ['done', DONE],
    ['partly done', DONE.map((result) => ({ ...result, status: 'partial' }))],
    ['answered and then skipped', SKIPPED],
  ])("a session %s without amounts keeps another check-in's step", async (_, results) => {
    const { seriesId, ids } = await seed()
    const [first, second] = ids
    // The second session's time has gone, so it keeps the plan the first one had.
    await save(first!, MET, { at: new Date(startOf(DAYS[1]!).getTime() + MS_PER_HOUR) })
    const before = await snapshot(second!)
    expect(await planks([second!])).toEqual([30])
    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))

    if (results === SKIPPED) await save(second!, DONE)
    await save(second!, results)

    expect(await snapshot(second!)).toEqual(before)
  })

  it('a session with amounts that repeat its plan still takes the plan back to it', async () => {
    const { seriesId, ids } = await seed()
    const [first, second] = ids
    await save(first!, MET, { at: new Date(startOf(DAYS[1]!).getTime() + MS_PER_HOUR) })

    await save(second!, [plankDone(25), pressDone(7)])

    expect(await templateOf(seriesId)).toEqual(details())
  })

  it('a check-in corrected to no amounts takes back its own step alone', async () => {
    const { seriesId, ids } = await seed()
    const [first, ...rest] = ids
    await save(first!, [plankDone(30)])
    await save(first!, DONE)

    expect(await planks(rest)).toEqual(rest.map(() => 30))
    expect(await templateOf(seriesId)).toEqual(details())
  })

  it('a check-in corrected to no amounts takes its step back also once its cap has moved', async () => {
    const { seriesId, ids } = await seed()
    // Held to one step above the week before it, a session that is gone by the correction.
    const earlier = await addRow(seriesId, startOf(-3), details({ plank: 29 }))
    await save(ids[0]!, [plankDone(30)])
    expect(plankIn(await templateOf(seriesId))).toBe(31)
    await db.delete(events).where(eq(events.id, earlier))

    await save(ids[0]!, DONE)

    expect(plankIn(await templateOf(seriesId))).toBe(30)
  })

  it('a correction made weeks later finds the step the first save made', async () => {
    const { seriesId, ids } = await seed()
    // Held to one step above the week before it: 29 + 2.
    await addRow(seriesId, startOf(-3), details({ plank: 29 }))
    await save(ids[0]!, [plankDone(30)])
    expect(plankIn(await templateOf(seriesId))).toBe(31)
    const at = new Date(startOf(DAYS[5]!).getTime() + MS_PER_HOUR)
    const before = await snapshot(ids[0]!)

    await save(ids[0]!, [plankDone(30)], { at })
    expect(await snapshot(ids[0]!)).toEqual(before)

    await save(ids[0]!, [plankDone(10)], { at })
    expect(plankIn(await templateOf(seriesId))).toBe(27)
    // The sessions whose time has gone keep the plan they had.
    expect(await planks(ids.slice(1))).toEqual([31, 31, 31, 31, 31, 27, 27, 27])
  })

  it('saving again heals a progression that failed the first time', async () => {
    const { seriesId, ids } = await seed()
    const [first, ...rest] = ids
    const before = await snapshot(first!)
    const failed = failOnce(SESSION_WRITE)

    await save(first!, MET, { progressionFails: true })
    expect(failed()).toBe(true)
    expect(await snapshot(first!)).toEqual(before)

    await save(first!, MET)
    expect(await planks(rest)).toEqual(rest.map(() => 33))
    expect(await presses(rest)).toEqual(rest.map(() => '22.5 lb'))
    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))
  })

  it('a correction that failed is healed when it is saved again', async () => {
    const { seriesId, ids } = await seed()
    const [first, ...rest] = ids
    await save(first!, MET)
    const failed = failOnce(SERIES_WRITE)
    await save(first!, MISSED, { progressionFails: true })
    expect(failed()).toBe(true)
    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))

    await save(first!, MISSED)

    expect(await templateOf(seriesId)).toEqual(details({ plank: 27, press: '17.5 lb' }))
    expect(await planks(rest)).toEqual(rest.map(() => 27))
  })

  it('a missed session then a check-in carries on from the current plan', async () => {
    const { seriesId, ids } = await seed()
    await save(ids[0]!, MET)

    // Wednesday and Friday are missed; next Monday is done as planned.
    await save(ids[3]!, [plankDone(33), pressDone(10, '22.5 lb')])

    expect(await planks([ids[1]!, ids[2]!])).toEqual([33, 33])
    const rest = ids.slice(4)
    expect(await planks(rest)).toEqual(rest.map(() => 36))
    expect(await presses(rest)).toEqual(rest.map(() => '25 lb'))
    expect(await templateOf(seriesId)).toEqual(details({ plank: 36, press: '25 lb' }))
  })
})

describe('what was lifted against what was planned', () => {
  it('a weight typed as 100 lb on a 20 lb plan gives one step above the plan', async () => {
    const { seriesId, ids } = await seed()
    await save(ids[0]!, [pressDone(10, '100 lb')])

    expect(await presses(ids.slice(1))).toEqual(ids.slice(1).map(() => '22.5 lb'))
    expect(pressIn(await templateOf(seriesId))).toBe('22.5 lb')
  })

  it('a light day at 20 lb on a 40 lb plan keeps the plan', async () => {
    const template = details({ press: '40 lb' })
    const { seriesId, ids } = await seed({ template })
    await save(ids[0]!, [pressDone(10, '20 lb'), plankDone(30)])

    expect(await presses(ids.slice(1))).toEqual(ids.slice(1).map(() => '40 lb'))
    // The plank was met, so the same save did move the plan.
    expect(await templateOf(seriesId)).toEqual(details({ press: '40 lb', plank: 33 }))
  })
})

describe('more than the planned weight, for too few reps', () => {
  it('keeps the plan: the miss was on another weight', async () => {
    const { seriesId, ids } = await seed()

    await save(ids[0]!, [pressDone(4, '30 lb')])
    expect(await templateOf(seriesId)).toEqual(details())

    await save(ids[0]!, [pressDone(4)])
    expect(await templateOf(seriesId)).toEqual(details({ press: '17.5 lb' }))
    expect(await presses(ids.slice(1))).toEqual(ids.slice(1).map(() => '17.5 lb'))
  })
})

describe('a weight logged where none was planned', () => {
  it('is the plan of the next session, which then steps as any other', async () => {
    const template = details()
    const { dose } = itemIn(template, 'press')
    Reflect.deleteProperty(dose, 'weight')
    const { seriesId, ids } = await seed({ template })

    await save(ids[0]!, [pressDone(8, '45 lb')])
    expect(await presses(ids.slice(1, 4))).toEqual(['45 lb', '45 lb', '45 lb'])

    await save(ids[1]!, [pressDone(10, '45 lb')])
    expect(await presses(ids.slice(1, 4))).toEqual(['45 lb', '47.5 lb', '47.5 lb'])

    // Wednesday's 45 lb is in Friday's week.
    await save(ids[2]!, [pressDone(10, '47.5 lb')])
    expect(await pressOf(ids[3]!)).toBe('47.5 lb')
    expect(pressIn(await templateOf(seriesId))).toBe('47.5 lb')
  })
})

describe('bodyweight moves', () => {
  const template = details({ extra: [PUSH_UP] })

  it('takes the next move with its cues, without the picture, and takes it back', async () => {
    const { seriesId, ids } = await seed({ template })
    await save(ids[0]!, [pushDone(10)])

    for (const item of [
      await itemOf(ids[1]!, 'push'),
      itemIn(await templateOf(seriesId), 'push'),
    ]) {
      expect(item).toMatchObject({ name: 'Push-up', variant: 'Close-grip push-up' })
      expect(item.cues).not.toEqual(PUSH_UP.cues)
      expect(item).not.toHaveProperty('diagram')
      expect(item.dose).toEqual(PUSH_UP.dose)
    }

    await save(ids[0]!, [{ itemId: 'push', status: 'skipped' }])
    expect((await rowOf(ids[1]!)).details).toEqual(template)
    expect(await templateOf(seriesId)).toEqual(template)
  })

  it('goes one move down when badly missed', async () => {
    const { seriesId, ids } = await seed({ template })
    await save(ids[0]!, [pushDone(3)])

    expect(await itemOf(ids[1]!, 'push')).toMatchObject({ variant: 'Knee push-up' })
    expect(itemIn(await templateOf(seriesId), 'push')).toMatchObject({ variant: 'Knee push-up' })
  })

  it('leaves a session whose cues a person wrote, and moves its other items', async () => {
    const own = details({ extra: [{ ...PUSH_UP, cues: ['My own cue'] }] })
    const { seriesId, ids } = await seed({ template })
    await editSession(ids[1]!, own)

    await save(ids[0]!, [pushDone(10), plankDone(30)])

    expect(itemIn(await templateOf(seriesId), 'push').variant).toBe('Close-grip push-up')
    expect((await itemOf(ids[3]!, 'push')).variant).toBe('Close-grip push-up')
    expect(await itemOf(ids[1]!, 'push')).toMatchObject({ ...PUSH_UP, cues: ['My own cue'] })
    expect(await plankOf(ids[1]!)).toBe(33)
  })

  it('does not spread the cues a person wrote on the session that is checked in', async () => {
    const { seriesId, ids } = await seed({ template })
    await editSession(ids[0]!, details({ extra: [{ ...PUSH_UP, cues: ['My own cue'] }] }))

    await save(ids[0]!, [pushDone(10), plankDone(30)])

    expect(await templateOf(seriesId)).toEqual(details({ extra: [PUSH_UP], plank: 33 }))
    expect((await rowOf(ids[1]!)).details).toEqual(details({ extra: [PUSH_UP], plank: 33 }))
  })
})

describe('one session a person changed by hand', () => {
  it.each([
    ['harder and met', 60, 60],
    ['harder and half done', 60, 50],
    ['harder and badly missed', 60, 20],
    ['one step harder and met', 33, 33],
    ['lighter and met', 20, 20],
    ['one step lighter and badly missed', 27, 5],
  ])('made %s never spreads', async (_name, planned, held) => {
    const { seriesId, ids } = await seed()
    const [first, ...rest] = ids
    await editSession(first!, details({ plank: planned }))

    await save(first!, [plankDone(held), pressDone(10)])

    expect(await planks(rest)).toEqual(rest.map(() => 30))
    // The press of the same session was left as planned, so it moves on.
    expect(await presses(rest)).toEqual(rest.map(() => '22.5 lb'))
    expect(await templateOf(seriesId)).toEqual(details({ press: '22.5 lb' }))

    // Nor does it when it is saved again.
    await save(first!, [plankDone(planned), pressDone(10)])
    expect(await templateOf(seriesId)).toEqual(details({ press: '22.5 lb' }))
    expect(await planks(rest)).toEqual(rest.map(() => 30))
    expect(await plankOf(first!)).toBe(planned)
  })

  it('spreads nothing when its item is skipped or left out', async () => {
    const { seriesId, ids } = await seed()
    const [first, ...rest] = ids
    await editSession(first!, details({ plank: 40 }))
    const before = await snapshot(first!)

    await save(first!, SKIPPED)
    expect(await snapshot(first!)).toEqual(before)

    await save(first!, [pressDone(10)])
    expect(await planks(rest)).toEqual(rest.map(() => 30))
    expect(await templateOf(seriesId)).toEqual(details({ press: '22.5 lb' }))
  })

  it('keeps its changed item while its neighbours move, through every later check-in', async () => {
    const { seriesId, ids } = await seed()
    const edited = ids[4]!
    // The very number the plan is about to reach: a person's all the same.
    await editSession(edited, details({ plank: 33 }))

    await save(ids[0]!, MET)
    expect(await planks([ids[3]!, edited, ids[5]!])).toEqual([33, 33, 33])
    await save(ids[3]!, [plankDone(33), pressDone(10, '22.5 lb')])

    // The record that the plan is this session's own stays through each check-in.
    const moved = marked(details({ plank: 33, press: '25 lb' }), 'plank')
    expect((await rowOf(edited)).details).toEqual(
      moved.map((block) => (block.kind === 'exercise' ? { ...block, ownPlan: true } : block)),
    )
    expect(await plankOf(ids[5]!)).toBe(36)
    expect(plankIn(await templateOf(seriesId))).toBe(36)
  })

  it('put back on the old plan stays there when the check-in is corrected', async () => {
    const { seriesId, ids } = await seed()
    await save(ids[0]!, MET)
    await editSession(ids[3]!, details())

    await save(ids[0]!, MISSED)

    expect(await planks([ids[1]!, ids[3]!, ids[4]!])).toEqual([27, 30, 27])
    expect(await pressOf(ids[3]!)).toBe('20 lb')
    expect(plankIn(await templateOf(seriesId))).toBe(27)
  })

  it('given its own cues or another exercise, keeps the whole item', async () => {
    const { seriesId, ids } = await seed()
    const plankAs = (change: Partial<SessionItem>): DetailBlock[] => {
      const list = details()
      Object.assign(itemIn(list, 'plank'), change)
      return list
    }
    await editSession(ids[1]!, plankAs({ cues: ['My cue'] }))
    await editSession(ids[2]!, plankAs({ name: 'Side plank' }))

    await save(ids[0]!, MET)

    expect(await itemOf(ids[1]!, 'plank')).toMatchObject({ ...plankItem(30), cues: ['My cue'] })
    expect(await itemOf(ids[2]!, 'plank')).toMatchObject({ ...plankItem(30), name: 'Side plank' })
    expect(await presses([ids[1]!, ids[2]!])).toEqual(['22.5 lb', '22.5 lb'])
    expect(plankIn(await templateOf(seriesId))).toBe(33)
  })
})

describe('the plan a person changed on the series', () => {
  it('stands through check-ins on the old plan, reaches the sessions, and moves by its own', async () => {
    const { seriesId, ids } = await seed()
    await editSeries(seriesId, details({ plank: 45, press: '40 lb' }))

    // Monday was still on the old plan.
    await save(ids[0]!, MET)
    expect(await templateOf(seriesId)).toEqual(
      marked(details({ plank: 45, press: '40 lb' }), 'plank', 'press'),
    )
    for (const id of ids.slice(1)) {
      expect((await rowOf(id)).details).toEqual(details({ plank: 45, press: '40 lb' }))
    }

    // Monday's 30 seconds and 20 lb are in Wednesday's week: no second step on top.
    const metNew = [plankDone(45), pressDone(10, '40 lb')]
    await save(ids[1]!, metNew)
    expect(plankIn(await templateOf(seriesId))).toBe(45)
    expect(pressIn(await templateOf(seriesId))).toBe('40 lb')

    await save(ids[3]!, metNew)
    const grown = details({ plank: 49, press: '42.5 lb' })
    expect(await templateOf(seriesId)).toEqual(grown)
    for (const id of ids.slice(4)) expect((await rowOf(id)).details).toEqual(grown)
  })

  it('goes down from its own numbers when a session done on it is badly missed', async () => {
    const { seriesId, ids } = await seed()
    await editSeries(seriesId, details({ plank: 45 }))
    await save(ids[0]!, [plankDone(30)])

    await save(ids[1]!, [plankDone(10)])

    expect(await templateOf(seriesId)).toEqual(details({ plank: 41 }))
    expect(await planks(ids.slice(2))).toEqual(ids.slice(2).map(() => 41))
  })

  it('stays when an earlier check-in is corrected, and reaches the sessions', async () => {
    const { seriesId, ids } = await seed()
    await save(ids[0]!, MET)
    await editSeries(seriesId, details({ plank: 50, press: '22.5 lb' }))

    await save(ids[0]!, MISSED)

    expect(await templateOf(seriesId)).toEqual(
      marked(details({ plank: 50, press: '17.5 lb' }), 'plank'),
    )
    for (const id of ids.slice(1)) {
      expect((await rowOf(id)).details).toEqual(details({ plank: 50, press: '17.5 lb' }))
    }
  })

  it.each([
    [
      'on the Events page',
      (seriesId: string) => updateSeriesFor(OWNER, { id: seriesId, details: details() }),
    ],
    [
      'with All in series',
      (_seriesId: string, eventId: string) =>
        updateSeriesOccurrencesFor(OWNER, { eventId, fields: { details: details() } }),
    ],
  ])(
    'a step taken back %s stays back when the check-in is saved again',
    async (_name, takeBack) => {
      const { seriesId, ids } = await seed()
      await save(ids[0]!, MET)
      expect(await takeBack(seriesId, ids[1]!)).toHaveProperty('data')

      await save(ids[0]!, [{ ...MET[0]!, note: 'Felt easy' }, MET[1]!])

      const template = await templateOf(seriesId)
      expect([plankIn(template), pressIn(template)]).toEqual([30, '20 lb'])
      for (const id of ids.slice(1)) expect((await rowOf(id)).details).toEqual(details())
    },
  )
})

describe('sessions logged late', () => {
  /** After Wednesday's session, with neither it nor Monday's checked in. */
  const at = new Date(startOf(DAYS[1]!).getTime() + 2 * MS_PER_HOUR)

  it('in order: a step up, then a step down from what the second session planned', async () => {
    const { seriesId, ids } = await seed()
    await save(ids[0]!, MET, { at })
    expect(await planks(ids.slice(1, 3))).toEqual([30, 33])

    await save(ids[1]!, MISSED, { at })

    expect(await templateOf(seriesId)).toEqual(details({ plank: 27, press: '17.5 lb' }))
    expect(await planks(ids.slice(2))).toEqual(ids.slice(2).map(() => 27))
  })

  it('the later one first: the older check-in moves nothing', async () => {
    const { seriesId, ids } = await seed()
    await save(ids[1]!, MISSED, { at })
    const before = await snapshot(ids[0]!)

    await save(ids[0]!, MET, { at })

    expect(await snapshot(ids[0]!)).toEqual(before)
    expect(await templateOf(seriesId)).toEqual(details({ plank: 27, press: '17.5 lb' }))
  })

  it('both met in one week give one step', async () => {
    const { seriesId, ids } = await seed()
    await save(ids[0]!, MET, { at })
    await save(ids[1]!, MET, { at })

    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))
    expect(await planks(ids.slice(2))).toEqual(ids.slice(2).map(() => 33))
  })
})

describe('sessions behind the plan of the series', () => {
  it('catch up at a check-in that moves nothing itself, not at a skipped one', async () => {
    const { seriesId, ids } = await seed()
    await setPlan(ids[4]!, { plank: 25 })
    const series = await seriesOf(seriesId)

    await save(ids[0]!, SKIPPED)
    expect(await plankOf(ids[4]!)).toBe(25)

    await save(ids[0]!, [{ ...plankDone(28), status: 'partial' }])
    expect((await rowOf(ids[4]!)).details).toEqual(details())
    // Nothing about the series itself was written.
    expect(await seriesOf(seriesId)).toEqual(series)
    expect((await rowOf(ids[4]!)).updatedAt).toEqual(LONG_AGO)
  })

  it('a session a sweep adds during a save catches up at the next one', async () => {
    const { seriesId, ids } = await seed()
    let fresh = ''
    const ran = justBefore(SERIES_WRITE, async () => {
      fresh = await addRow(seriesId, startOf(21), details())
    })
    await save(ids[0]!, MET)
    expect(ran()).toBe(true)
    expect(await plankOf(ids[1]!)).toBe(33)
    expect(await plankOf(fresh)).toBe(30)

    await save(ids[1]!, [plankDone(33), pressDone(10, '22.5 lb')])
    expect((await rowOf(fresh)).details).toEqual(details({ plank: 33, press: '22.5 lb' }))
  })

  it('sessions a new series time rebuilt from the plan before a save catch up at the next one', async () => {
    const { seriesId, ids } = await seed()
    vi.useFakeTimers({ toFake: ['Date'], now: startOf(0) })
    // The check-in lands after the time edit has read the series, before it writes.
    let isSaved = false
    const ran = justBefore(SERIES_WRITE, async () => {
      await save(ids[0]!, MET)
      isSaved = true
    })
    const edited = await updateSeriesFor(OWNER, { id: seriesId, startMinutes: 10 * 60 })
    expect(edited).toHaveProperty('data')
    expect([ran(), isSaved]).toEqual([true, true])
    expect(plankIn(await templateOf(seriesId))).toBe(33)

    const [next, ...later] = await idsAfter(seriesId, new Date())
    expect(later.length).toBeGreaterThan(0)
    await save(next!, [plankDone(await plankOf(next!)), pressDone(8, '22.5 lb')])
    expect(await planks(later)).toEqual(later.map(() => 33))
  })

  it('sessions an All in series time edit rebuilt during a save catch up at the next one', async () => {
    const { seriesId, ids } = await seed()
    const wednesday = startOf(DAYS[1]!).getTime()
    const ran = justBefore(SERIES_WRITE, async () => {
      const edited = await updateSeriesOccurrencesFor(OWNER, {
        eventId: ids[1]!,
        startAt: new Date(wednesday + MS_PER_HOUR).toISOString(),
        endAt: new Date(wednesday + 2 * MS_PER_HOUR).toISOString(),
      })
      expect(edited).toHaveProperty('data')
    })
    await save(ids[0]!, MET)
    expect(ran()).toBe(true)
    const [next, ...later] = await idsAfter(seriesId, new Date())
    expect((await rowOf(next!)).startAt).toEqual(new Date(wednesday + MS_PER_HOUR))
    expect(later.length).toBeGreaterThan(0)

    await save(next!, [plankDone(await plankOf(next!)), pressDone(10, await pressOf(next!))])

    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))
    for (const id of later) {
      expect((await rowOf(id)).details).toEqual(details({ plank: 33, press: '22.5 lb' }))
    }
  })
})

// Two tabs: one saves a new time while the other's save, or a check-in, lands
// between its read and its write.
describe('a plan changed while a new time is on its way', () => {
  const SQUAT: SessionItem = { ...plankItem(40), id: 'squat', name: 'Wall sit' }
  const added = details({ extra: [SQUAT] })
  const removed = details().map((block) =>
    block.kind === 'exercise'
      ? { ...block, plan: { routes: [{ id: 'main', name: 'Main', items: [plankItem(30)] }] } }
      : block,
  ) as DetailBlock[]
  const itemIds = (list: readonly DetailBlock[]): string[] => itemsOf(list).map(({ id }) => id)

  /** "All in series" with a new plan, from the session `eventId`. */
  async function editAll(eventId: string, list: DetailBlock[]): Promise<void> {
    expect(
      await updateSeriesOccurrencesFor(OWNER, { eventId, fields: { details: list } }),
    ).toHaveProperty('data')
  }
  const moveSeries = (seriesId: string) =>
    updateSeriesFor(OWNER, { id: seriesId, startMinutes: 10 * 60 })
  const moveAll = (eventId: string, day: number) =>
    updateSeriesOccurrencesFor(OWNER, {
      eventId,
      startAt: new Date(startOf(day).getTime() + MS_PER_HOUR).toISOString(),
      endAt: new Date(startOf(day).getTime() + 2 * MS_PER_HOUR).toISOString(),
    })

  const EDITS = [
    ['an exercise added on the Events page', added, 'form'],
    ['an exercise removed on the Events page', removed, 'form'],
    ['an exercise added by "All in series"', added, 'all'],
    ['an exercise removed by "All in series"', removed, 'all'],
  ] as const

  it.each(EDITS)(
    'from the Events page: %s refuses it, and it writes nothing',
    async (_, to, by) => {
      const { seriesId, ids } = await seed()
      vi.useFakeTimers({ toFake: ['Date'], now: startOf(0) })
      let written: unknown
      const ran = justBefore(SERIES_WRITE, async () => {
        await (by === 'form' ? editSeries(seriesId, to) : editAll(ids[1]!, to))
        written = await snapshot('')
      })

      expect(await moveSeries(seriesId)).toEqual({
        error: SERIES_CHANGED,
      })

      expect(ran()).toBe(true)
      expect(await snapshot('')).toEqual(written)

      expect(await moveSeries(seriesId)).toHaveProperty('data')
      const wanted = itemIds(to)
      expect(itemIds(await templateOf(seriesId))).toEqual(wanted)
      const upcoming = await idsAfter(seriesId, new Date())
      expect(upcoming.length).toBeGreaterThan(0)
      for (const id of upcoming) expect(itemIds((await rowOf(id)).details)).toEqual(wanted)
    },
  )

  it.each(EDITS)('from "All in series": %s stands in every session', async (_, to, by) => {
    const { seriesId, ids } = await seed()
    vi.useFakeTimers({ toFake: ['Date'], now: startOf(0) })
    const ran = justBefore(SERIES_WRITE, () =>
      by === 'form' ? editSeries(seriesId, to) : editAll(ids[2]!, to),
    )
    const before = await Promise.all(ids.map(async (id) => itemIds((await rowOf(id)).details)))

    expect(await moveAll(ids[1]!, DAYS[1]!)).toHaveProperty('data')

    expect(ran()).toBe(true)
    expect(itemIds(await templateOf(seriesId))).toEqual(itemIds(to))
    // A plan saved on the Events page never reaches the sessions that stand.
    for (const [index, id] of ids.entries()) {
      if (index === 0) continue
      expect(itemIds((await rowOf(id)).details)).toEqual(
        by === 'form' ? before[index] : itemIds(to),
      )
    }
  })

  it('from "All in series": goes through beside a check-in that steps the plan', async () => {
    const { seriesId, ids } = await seed()
    vi.useFakeTimers({ toFake: ['Date'], now: startOf(0) })
    const ran = justBefore(SERIES_WRITE, () => save(ids[0]!, MET))

    expect(await moveAll(ids[1]!, DAYS[1]!)).toHaveProperty('data')

    expect(ran()).toBe(true)
    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))
    expect(await planks(ids.slice(1))).toEqual(ids.slice(1).map(() => 33))
  })

  // Friday has a plan of its own, and its first session's check-in steps it.
  describe('on a weekday with its own plan', () => {
    const own = details({ alt: 45 })
    const stepped = details({ plank: 33, press: '22.5 lb', alt: 45 })
    const [, , FIRST_FRIDAY] = DAYS
    const hourLater = (day: number) => ({
      startAt: new Date(startOf(day).getTime() + MS_PER_HOUR).toISOString(),
      endAt: new Date(startOf(day).getTime() + 2 * MS_PER_HOUR).toISOString(),
    })
    const storedDay = async (seriesId: string, weekday: number) =>
      (await seriesOf(seriesId)).dayVariants.find((variant) => variant.weekday === weekday)

    const SAVES: [string, (seeded: Seeded) => Promise<unknown>, 'gone'?][] = [
      ['a new time on the Events page', ({ seriesId }: Seeded) => moveSeries(seriesId)],
      ['a new time for "All in series"', ({ ids }: Seeded) => moveAll(ids[3]!, DAYS[3]!)],
      [
        'a new name for "All in series"',
        ({ ids }: Seeded) =>
          updateSeriesOccurrencesFor(OWNER, { eventId: ids[3]!, fields: { title: 'Training' } }),
      ],
      [
        'a new time for "Every Monday"',
        ({ ids }: Seeded) =>
          updateSeriesDayFor(OWNER, { eventId: ids[3]!, ...hourLater(DAYS[3]!) }),
      ],
      [
        'a new time for "Every Friday"',
        ({ ids }: Seeded) =>
          updateSeriesDayFor(OWNER, { eventId: ids[5]!, ...hourLater(DAYS[5]!) }),
      ],
      [
        'a new name for "Every Friday"',
        ({ ids }: Seeded) => updateSeriesDayFor(OWNER, { eventId: ids[5]!, title: 'Long day' }),
      ],
      [
        "that day's new name on the Events page",
        ({ seriesId }: Seeded) =>
          updateSeriesFor(OWNER, {
            id: seriesId,
            dayVariants: [{ weekday: FRIDAY, title: 'Long day', keepDetails: true }],
          }),
      ],
      [
        "another day's own plan on the Events page",
        ({ seriesId }: Seeded) =>
          updateSeriesFor(OWNER, {
            id: seriesId,
            dayVariants: [{ weekday: MONDAY, details: details({ plank: 50 }) }],
          }),
      ],
      [
        "a new colour, that day's plan sent as it was read, on the Events page",
        ({ seriesId }: Seeded) =>
          updateSeriesFor(OWNER, {
            id: seriesId,
            color: 'red',
            dayVariants: [{ weekday: FRIDAY, details: own }],
          }),
      ],
      [
        "that day's own plan given up on the Events page",
        ({ seriesId }: Seeded) =>
          updateSeriesFor(OWNER, { id: seriesId, dayVariants: [{ weekday: FRIDAY }] }),
        'gone',
      ],
    ]

    it.each(SAVES)('%s goes through beside a check-in that steps it', async (_, saveIt, gone) => {
      const seeded = await seed({ friday: own })
      const { seriesId, ids } = seeded
      vi.useFakeTimers({ toFake: ['Date'], now: startOf(FIRST_FRIDAY!) })
      const ran = justBefore(SERIES_WRITE, async () => {
        await save(ids[2]!, MET)
        expect(await fridayOf(seriesId)).toEqual(stepped)
      })

      expect(await saveIt(seeded)).toHaveProperty('data')

      expect(ran()).toBe(true)
      if (gone) expect(await storedDay(seriesId, FRIDAY)).toBeUndefined()
      else expect(await fridayOf(seriesId)).toEqual(stepped)
      expect(await templateOf(seriesId)).toEqual(details())
    })

    it.each([
      ['an exercise added to it', details({ alt: 45, extra: [SQUAT] }), undefined],
      ['its name changed', own, 'Long day'],
    ])('%s refuses a new time, which writes nothing', async (_, list, title) => {
      const { seriesId } = await seed({ friday: own })
      vi.useFakeTimers({ toFake: ['Date'], now: startOf(0) })
      let written: unknown
      const ran = justBefore(SERIES_WRITE, async () => {
        const change = { weekday: FRIDAY, title, details: list }
        expect(
          await updateSeriesFor(OWNER, { id: seriesId, dayVariants: [change] }),
        ).toHaveProperty('data')
        written = await snapshot('')
      })

      expect(await moveSeries(seriesId)).toEqual({
        error: SERIES_CHANGED,
      })

      expect(ran()).toBe(true)
      expect(await snapshot('')).toEqual(written)
    })

    it('a save that writes its plan is refused beside the check-in, and keeps the step', async () => {
      const { seriesId, ids } = await seed({ friday: own })
      vi.useFakeTimers({ toFake: ['Date'], now: startOf(FIRST_FRIDAY!) })
      const ran = justBefore(SERIES_WRITE, () => save(ids[2]!, MET))

      expect(
        await updateSeriesFor(OWNER, {
          id: seriesId,
          startMinutes: 10 * 60,
          dayVariants: [{ weekday: FRIDAY, details: details({ plank: 50, alt: 45 }) }],
        }),
      ).toEqual({ error: SERIES_CHANGED })

      expect(ran()).toBe(true)
      expect(await fridayOf(seriesId)).toEqual(stepped)
    })
  })
})

describe('the length of the event', () => {
  const runs = (minutes: number): DetailBlock[] => {
    const dose = { kind: 'duration', minutes } as const
    const route = { id: 'main', name: 'Main', items: [{ id: 'run', name: 'Run', dose, cues: [] }] }
    return [{ id: 'ex', kind: 'exercise', shared: false, plan: { routes: [route] } } as DetailBlock]
  }
  const runDone = (minutes: number): CheckInResult => ({
    itemId: 'run',
    status: 'done',
    actual: { kind: 'duration', minutes },
  })

  it('stops a run at 30 minutes in a 30 minute event, until the series is longer', async () => {
    const { seriesId, ids } = await seed({ template: runs(28), durationMin: 30 })
    await save(ids[0]!, [runDone(28)])
    expect(await templateOf(seriesId)).toEqual(runs(30))

    await save(ids[3]!, [runDone(30)])
    expect(await templateOf(seriesId)).toEqual(runs(30))

    // Rebuilt an hour after that check-in: Wednesday, Friday, then Monday.
    expect(await updateSeriesFor(OWNER, { id: seriesId, durationMin: 45 })).toHaveProperty('data')
    const [, , monday, ...later] = await idsAfter(seriesId, new Date())
    expect((await rowOf(monday!)).startAt).toEqual(startOf(DAYS[6]!))
    await save(monday!, [runDone(30)])

    expect(await templateOf(seriesId)).toEqual(runs(33))
    expect(later.length).toBeGreaterThan(0)
    for (const id of later) expect((await rowOf(id)).details).toEqual(runs(33))
  })

  it('one longer weekday does not grow the plan it shares past the other days', async () => {
    const { seriesId, ids } = await seed({
      template: runs(58),
      dayVariants: [{ weekday: FRIDAY, durationMin: 90 }],
    })
    for (const id of ids.slice(0, 3)) await save(id, [runDone(58)])

    expect(await templateOf(seriesId)).toEqual(runs(58))
    for (const id of ids.slice(3)) expect((await rowOf(id)).details).toEqual(runs(58))
  })

  it('a session logged late does not take two runs past it', async () => {
    const two = (first: number, second: number): DetailBlock[] => {
      const runOf = (id: string, minutes: number) => ({
        id,
        name: id,
        dose: { kind: 'duration', minutes },
        cues: [],
      })
      const route = { id: 'main', name: 'Main', items: [runOf('a', first), runOf('b', second)] }
      return [
        { id: 'ex', kind: 'exercise', shared: false, plan: { routes: [route] } } as DetailBlock,
      ]
    }
    const { seriesId, ids } = await seed({ template: two(20, 20), durationMin: 42 })
    await save(ids[1]!, [{ ...runDone(20), itemId: 'a' }])
    expect(await templateOf(seriesId)).toEqual(two(22, 20))

    await save(ids[0]!, [{ ...runDone(20), itemId: 'b' }], { at: startOf(3) })

    expect(await templateOf(seriesId)).toEqual(two(22, 20))
  })
})

describe('an item the series does not have', () => {
  it('moves nowhere', async () => {
    const dose = { kind: 'intervals', rounds: 5, workSec: 30, restSec: 30 } as const
    const bike: SessionItem = { id: 'bike', name: 'Bike', dose, cues: [] }
    const { seriesId, ids } = await seed()
    for (const id of ids) await setPlan(id, { extra: [bike] })

    await save(ids[0]!, [
      { itemId: 'bike', status: 'done', actual: { kind: 'intervals', rounds: 5 } },
      plankDone(30),
    ])

    expect((await rowOf(ids[1]!)).details).toEqual(details({ extra: [bike], plank: 33 }))
    expect(await templateOf(seriesId)).toEqual(details({ plank: 33 }))
  })
})

describe('weekdays with their own plan', () => {
  it('a weekday with its own plan stays whole when another day moves', async () => {
    const friday = details({ plank: 20 })
    const { seriesId, ids } = await seed({ friday })

    await save(ids[0]!, MET)

    // Its press is equal to the series' one, and still Friday's own.
    for (const id of fridays(ids)) expect((await rowOf(id)).details).toEqual(friday)
    expect(await fridayOf(seriesId)).toEqual(friday)
    const moved = details({ plank: 33, press: '22.5 lb' })
    expect(await templateOf(seriesId)).toEqual(moved)
    for (const id of others(ids)) expect((await rowOf(id)).details).toEqual(moved)
  })

  it('a weekday that reached the values of the series moves on alone', async () => {
    const { seriesId, ids } = await seed({
      template: details({ plank: 33 }),
      friday: details({ plank: 30 }),
    })
    const plansOf = async () => [
      plankIn(await templateOf(seriesId)),
      plankIn(await fridayOf(seriesId)),
    ]
    await save(ids[2]!, [plankDone(30)])
    expect(await plansOf()).toEqual([33, 33])

    await save(ids[5]!, [plankDone(10)])

    expect(await plansOf()).toEqual([33, 30])
    expect(await planks(ids.slice(6))).toEqual([33, 33, 30])
  })

  it('a corrected check-in of such a weekday takes back its own step alone', async () => {
    const { seriesId, ids } = await seed({
      template: details({ plank: 33 }),
      friday: details({ plank: 30 }),
    })
    await save(ids[2]!, [plankDone(30)])
    await save(ids[2]!, [plankDone(10)])

    expect(plankIn(await templateOf(seriesId))).toBe(33)
    expect(plankIn(await fridayOf(seriesId))).toBe(27)
    expect(await planks(ids.slice(3, 6))).toEqual([33, 33, 27])
  })

  // Once Monday's step is taken, its session at the old numbers equals Friday's
  // plan and no longer the series'. It is still a session of the series' plan.
  it('an equal weekday is no part of a correction made on another day', async () => {
    const { seriesId, ids } = await seed({ friday: details() })
    await save(ids[0]!, MET)
    expect(await fridayOf(seriesId)).toEqual(details())

    await save(ids[0]!, MISSED)

    expect(await templateOf(seriesId)).toEqual(details({ plank: 27, press: '17.5 lb' }))
    expect(await fridayOf(seriesId)).toEqual(details())
    expect(await planks(ids.slice(1, 4))).toEqual([27, 30, 27])
  })

  it('an equal weekday does not free the week of a second step', async () => {
    const { seriesId, ids } = await seed({ friday: details() })
    await save(ids[0]!, MET)
    await save(ids[1]!, [plankDone(33), pressDone(10, '22.5 lb')])

    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))
    expect(await fridayOf(seriesId)).toEqual(details())
  })
  it('a check-in on the lighter weekday moves that weekday alone', async () => {
    const { seriesId, ids } = await seed({ friday: details({ plank: 20 }) })
    const [firstFriday, ...laterFridays] = fridays(ids)

    await save(firstFriday!, [plankDone(20)])

    expect(await planks(laterFridays)).toEqual(laterFridays.map(() => 22))
    expect(await planks(others(ids))).toEqual(others(ids).map(() => 30))
    expect(plankIn(await templateOf(seriesId))).toBe(30)
    expect(plankIn(await fridayOf(seriesId))).toBe(22)
  })

  it.each([
    ['a free day', 3, 0],
    ['another weekday at noon', 4, 3 * MS_PER_HOUR],
  ])('a session dragged to %s waits, and moves no plan', async (_name, day, later) => {
    const { seriesId, ids } = await seed({ friday: details({ plank: 33, press: '22.5 lb' }) })
    const plans = async (): Promise<unknown[]> => [
      await templateOf(seriesId),
      await fridayOf(seriesId),
    ]
    // Wednesday's session. It holds 30, and Monday takes its plan to Friday's 33.
    await dragTo(ids[1]!, new Date(startOf(day).getTime() + later))
    await save(ids[0]!, MET)
    expect(await planks([ids[1]!, ids[3]!])).toEqual([30, 33])

    const held = await plans()
    for (const results of [MET, MET, MISSED]) {
      await save(ids[1]!, results)
      expect(await plans()).toEqual(held)
    }
  })

  // Friday's plan stands one step up, where Monday's first check-in led.
  it("a correction never takes a step back from another weekday's plan", async () => {
    const own = details({ plank: 33, press: '22.5 lb' })
    const { seriesId, ids } = await seed({ friday: own })
    await save(ids[0]!, MET)
    await dragTo(ids[0]!, startOf(1))
    await save(ids[3]!, [plankDone(33), pressDone(10)])
    const template = await templateOf(seriesId)

    await save(ids[0]!, MISSED)

    expect(await fridayOf(seriesId)).toEqual(own)
    expect(await templateOf(seriesId)).toEqual(template)
  })

  it('another exercise under the same id is left alone, and moves by its own check-in', async () => {
    const friday = details()
    Object.assign(itemIn(friday, 'press'), { name: 'Lateral raise' })
    const { seriesId, ids } = await seed({ friday })

    await save(ids[0]!, [pressDone(10)])
    expect(await fridayOf(seriesId)).toEqual(friday)
    expect(await presses(fridays(ids))).toEqual(fridays(ids).map(() => '20 lb'))
    expect(await presses(others(ids))).toEqual(others(ids).map(() => '22.5 lb'))

    await save(ids[2]!, [pressDone(10)])
    expect(pressIn(await fridayOf(seriesId))).toBe('22.5 lb')
    expect(await pressOf(ids[5]!)).toBe('22.5 lb')
    expect(pressIn(await templateOf(seriesId))).toBe('22.5 lb')
  })

  it('a weekday with only its own title follows the plan of the series', async () => {
    const dayVariants = [{ weekday: FRIDAY, title: 'Long gym' }]
    const { seriesId, ids } = await seed({ dayVariants })

    // A Friday session: its plan is the series' own.
    await save(ids[2]!, [plankDone(30)])

    expect(await planks(ids.slice(3))).toEqual(ids.slice(3).map(() => 33))
    const series = await seriesOf(seriesId)
    expect(plankIn(series.details)).toBe(33)
    expect(series.dayVariants).toEqual(dayVariants)
  })
})

describe('which plan a session follows', () => {
  it('a new base plan reaches its own weekdays while Friday still holds the old one', async () => {
    const { seriesId, ids } = await seed({ friday: details() })
    await editSeries(seriesId, details({ plank: 45 }))

    await save(ids[0]!, MET)

    expect(await planks(others(ids).slice(1))).toEqual(
      others(ids)
        .slice(1)
        .map(() => 45),
    )
    expect(await planks(fridays(ids))).toEqual(fridays(ids).map(() => 30))
    expect(await templateOf(seriesId)).toEqual(
      marked(details({ plank: 45, press: '22.5 lb' }), 'plank'),
    )
    expect(await fridayOf(seriesId)).toEqual(details())
  })

  it('a first plan of its own for Friday reaches the Fridays still on the base plan', async () => {
    const { seriesId, ids } = await seed()
    const own = [{ weekday: FRIDAY, details: details({ plank: 60 }) }]
    await db.update(eventSeries).set({ dayVariants: own }).where(eq(eventSeries.id, seriesId))

    await save(ids[0]!, [plankDone(30)])

    expect(await planks(fridays(ids))).toEqual(fridays(ids).map(() => 60))
    expect(await planks(others(ids).slice(1))).toEqual(
      others(ids)
        .slice(1)
        .map(() => 33),
    )
    expect((await seriesOf(seriesId)).dayVariants).toEqual(own)
  })
})

describe('several times a day', () => {
  const EVENING = { slot: 1, startMinutes: 18 * 60, durationMin: 60 }
  /** From the 09:00 session to the 18:00 one of the same day. */
  const TO_EVENING = 9 * MS_PER_HOUR
  const START = details()
  const STEPPED = details({ plank: 33, press: '22.5 lb' })

  // Both times of Friday hold the same plan, so only the start of the session
  // tells which one a check-in moves.
  it.each([
    { time: 'evening', morning: START, evening: STEPPED },
    { time: 'morning', morning: STEPPED, evening: START },
  ] as const)(
    'a check-in on Friday $time moves the plan of that time alone',
    async ({ time, ...plans }) => {
      const template = details({ plank: 20 })
      const { seriesId, ids } = await seed({
        template,
        friday: START,
        slots: [EVENING],
        dayVariants: [
          { weekday: FRIDAY, details: START },
          { weekday: FRIDAY, slot: EVENING.slot, details: START },
        ],
      })
      const mornings = fridays(ids)
      const evenings: string[] = []
      for (const id of mornings) {
        const startAt = new Date((await rowOf(id)).startAt!.getTime() + TO_EVENING)
        evenings.push(await addRow(seriesId, startAt, START, { slot: EVENING.slot }))
      }

      await save((time === 'evening' ? evenings : mornings)[0]!, MET)

      expect((await seriesOf(seriesId)).dayVariants).toEqual([
        { weekday: FRIDAY, details: plans.morning },
        { weekday: FRIDAY, slot: EVENING.slot, details: plans.evening },
      ])
      expect(await templateOf(seriesId)).toEqual(template)
      for (const id of mornings.slice(1)) {
        expect((await rowOf(id)).details).toEqual(plans.morning)
      }
      for (const id of evenings.slice(1)) {
        expect((await rowOf(id)).details).toEqual(plans.evening)
      }
      for (const id of others(ids)) expect((await rowOf(id)).details).toEqual(template)
    },
  )

  describe('each with its own plan, while a save of the series is on its way', () => {
    const SQUAT: SessionItem = { ...plankItem(40), id: 'squat', name: 'Wall sit' }
    const WITH_SQUAT = details({ extra: [SQUAT] })
    /** The same as stored: an exercise a person writes on a series is marked as set by hand. */
    const SQUAT_STORED = marked(details({ extra: [{ ...SQUAT }] }), SQUAT.id)
    const NEW_DOSES = details({ plank: 50 })
    const TIMES = ['morning', 'evening'] as const
    type Time = (typeof TIMES)[number]
    const otherOf = (time: Time): Time => (time === 'morning' ? 'evening' : 'morning')

    /** Friday's own plans as the series holds them, START where none is given. */
    const plansOf = (plans: Partial<Record<Time, DetailBlock[]>> = {}): DayVariant[] => [
      { weekday: FRIDAY, details: plans.morning ?? START },
      { weekday: FRIDAY, slot: EVENING.slot, details: plans.evening ?? START },
    ]

    /** The series, with the first Friday session of each time. */
    async function seedTimes(): Promise<{ seriesId: string } & Record<Time, string>> {
      const { seriesId, ids } = await seed({
        friday: START,
        slots: [EVENING],
        dayVariants: plansOf(),
      })
      const evenings: string[] = []
      for (const id of fridays(ids)) {
        const startAt = new Date((await rowOf(id)).startAt!.getTime() + TO_EVENING)
        evenings.push(await addRow(seriesId, startAt, START, { slot: EVENING.slot }))
      }
      vi.useFakeTimers({ toFake: ['Date'], now: startOf(DAYS[2]!) })
      return { seriesId, morning: fridays(ids)[0]!, evening: evenings[0]! }
    }

    const SAVES: [string, (time: Time) => object, (time: Time) => DayVariant[]][] = [
      [
        'a new time of the series',
        () => ({ startMinutes: 10 * 60 }),
        (time) => plansOf({ [time]: STEPPED }),
      ],
      [
        'a new colour, both plans sent as they were read',
        () => ({ color: 'red', dayVariants: plansOf() }),
        (time) => plansOf({ [time]: STEPPED }),
      ],
      [
        "the other time's new exercises",
        (time) => ({ dayVariants: plansOf({ [otherOf(time)]: WITH_SQUAT }) }),
        (time) => plansOf({ [time]: STEPPED, [otherOf(time)]: SQUAT_STORED }),
      ],
    ]

    it.each(
      SAVES.flatMap(([name, sent, stored]) => TIMES.map((time) => ({ name, sent, stored, time }))),
    )(
      '$name goes through beside a check-in that steps the $time one, and keeps the step',
      async ({ sent, stored, time }) => {
        const seeded = await seedTimes()
        const ran = justBefore(SERIES_WRITE, () => save(seeded[time], MET))

        expect(await updateSeriesFor(OWNER, { id: seeded.seriesId, ...sent(time) })).toHaveProperty(
          'data',
        )

        expect(ran()).toBe(true)
        expect((await seriesOf(seeded.seriesId)).dayVariants).toEqual(stored(time))
      },
    )

    it.each(TIMES)(
      'a save that writes the %s plan is refused beside a check-in that steps it',
      async (time) => {
        const seeded = await seedTimes()
        const ran = justBefore(SERIES_WRITE, () => save(seeded[time], MET))

        expect(
          await updateSeriesFor(OWNER, {
            id: seeded.seriesId,
            dayVariants: plansOf({ [time]: NEW_DOSES }),
          }),
        ).toEqual({ error: SERIES_CHANGED })

        expect(ran()).toBe(true)
        expect((await seriesOf(seeded.seriesId)).dayVariants).toEqual(plansOf({ [time]: STEPPED }))
      },
    )

    it.each(TIMES)(
      'a step of the %s one lets no change to the exercises of the other through',
      async (time) => {
        const { seriesId, ...first } = await seedTimes()
        const changed = plansOf({ [time]: STEPPED, [otherOf(time)]: WITH_SQUAT })
        let written: unknown
        const ran = justBefore(SERIES_WRITE, async () => {
          await save(first[time], MET)
          expect(
            await updateSeriesFor(OWNER, { id: seriesId, dayVariants: changed }),
          ).toHaveProperty('data')
          written = await snapshot('')
        })

        expect(
          await updateSeriesFor(OWNER, {
            id: seriesId,
            startMinutes: 10 * 60,
            dayVariants: plansOf(),
          }),
        ).toEqual({ error: SERIES_CHANGED })

        expect(ran()).toBe(true)
        expect(await snapshot('')).toEqual(written)
        expect((await seriesOf(seriesId)).dayVariants).toEqual(
          plansOf({ [time]: STEPPED, [otherOf(time)]: SQUAT_STORED }),
        )
      },
    )
  })
})

describe('a series with no time zone', () => {
  it('has its weekdays read in UTC', async () => {
    const thursday = [{ weekday: FRIDAY - 1, details: details({ plank: 20 }) }]
    // The rows start on Friday at 09:00 in Auckland: Thursday at 20:00 in UTC.
    const { seriesId, ids } = await seed({
      timeZone: null,
      weekdays: [0, 2, FRIDAY - 1],
      startMinutes: 20 * 60,
      friday: details({ plank: 20 }),
      dayVariants: thursday,
    })

    await save(ids[2]!, [plankDone(20)])

    expect(await planks(ids.slice(3, 6))).toEqual([30, 30, 22])
    const series = await seriesOf(seriesId)
    expect(plankIn(series.details)).toBe(30)
    expect(plankIn(series.dayVariants[0]!.details!)).toBe(22)
  })
})

describe('the rows a series gets later', () => {
  it('a new time for the series keeps the progress', async () => {
    const { seriesId, ids } = await seed()
    await save(ids[0]!, [plankDone(30)])
    await save(ids[3]!, [plankDone(33)])

    // Still an hour after the second check-in.
    const edited = await updateSeriesFor(OWNER, { id: seriesId, startMinutes: 10 * 60 })

    expect(edited).toHaveProperty('data')
    const upcoming = await idsAfter(seriesId, new Date())
    expect(upcoming.length).toBeGreaterThan(0)
    expect(new Set(await planks(upcoming))).toEqual(new Set([36]))
    // They are the rebuilt rows, on the new time.
    expect((await rowOf(upcoming[0]!)).startAt).toEqual(
      new Date(startOf(DAYS[4]!).getTime() + MS_PER_HOUR),
    )
    expect(plankIn(await templateOf(seriesId))).toBe(36)
  })

  it('a session generated after the check-in is on the current plan, and moves on when dragged', async () => {
    const { seriesId, ids } = await seed()
    await save(ids[0]!, MET)

    expect(await generateEvents(OWNER)).toBeGreaterThan(1)
    const fresh = await idsAfter(seriesId, startOf(DAYS.at(-1)!))
    for (const id of fresh) {
      expect((await rowOf(id)).details).toEqual(details({ plank: 33, press: '22.5 lb' }))
    }

    // Monday's session is dragged to Tuesday.
    const { startAt } = await rowOf(fresh[0]!)
    const tuesday = new Date(startAt!.getTime() + MS_PER_DAY)
    const dragged = await updateEventFor(OWNER, {
      id: fresh[0]!,
      startAt: tuesday.toISOString(),
      endAt: new Date(tuesday.getTime() + MS_PER_HOUR).toISOString(),
    })
    expect(dragged).toHaveProperty('data')

    await save(ids[3]!, [plankDone(33)])
    expect((await rowOf(fresh[0]!)).startAt).toEqual(tuesday)
    expect(await planks(fresh)).toEqual(fresh.map(() => 36))
  })
})

describe('check-ins on other sessions and other routes', () => {
  it('stops for the items a later session recorded on that route, and for those alone', async () => {
    const seeded = await seed()
    const { seriesId, ids } = seeded
    await plantCheckIn(seeded, 2, [plankDone(30)])

    await save(ids[0]!, MET)
    expect(await templateOf(seriesId)).toEqual(details({ press: '22.5 lb' }))
    expect((await rowOf(ids[3]!)).details).toEqual(details({ press: '22.5 lb' }))

    await save(ids[0]!, [plankDone(30)], { routeId: 'alt' })
    expect(await templateOf(seriesId)).toEqual(details({ alt: 33 }))
    expect((await rowOf(ids[3]!)).details).toEqual(details({ alt: 33 }))
  })

  it("is not stopped by a later check-in on another weekday's own plan", async () => {
    const seeded = await seed({ friday: details({ plank: 20 }) })
    await plantCheckIn(seeded, 2, [plankDone(20), pressDone(10)])

    await save(seeded.ids[0]!, MET)

    expect(await templateOf(seeded.seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))
  })

  it('is not stopped for an item the later session had changed by hand', async () => {
    const seeded = await seed()
    await editSession(seeded.ids[1]!, details({ plank: 45 }))
    await plantCheckIn(seeded, 1, [plankDone(45), pressDone(10)])

    await save(seeded.ids[0]!, MET)

    expect(await templateOf(seeded.seriesId)).toEqual(details({ plank: 33 }))
  })
  it.each([
    ['that skipped everything', SKIPPED, 'main'],
    ['on another route', [plankDone(30)], 'alt'],
    ['of the whole event', wholeEventResults('did', undefined), null],
  ] as const)('is not stopped by a later check-in %s', async (_name, results, routeId) => {
    const seeded = await seed()
    const { seriesId, ids } = seeded
    await plantCheckIn(seeded, 1, [...results], routeId)
    const rest = ids.slice(2)

    await save(ids[0]!, MET)
    expect(await planks(rest)).toEqual(rest.map(() => 33))
    // The checked-in session itself keeps its plan.
    expect((await rowOf(ids[1]!)).details).toEqual(details())

    await save(ids[0]!, MISSED)
    expect(await planks(rest)).toEqual(rest.map(() => 27))
    expect(await templateOf(seriesId)).toEqual(details({ plank: 27, press: '17.5 lb' }))
  })

  it.each([
    ['on a route the plan no longer has', [plankDone(30)], 'gone'],
    ['whose results no longer read', 'not results', 'main'],
  ])('a check-in before this one %s takes nothing back', async (_name, results, routeId) => {
    const seeded = await seed()
    const { seriesId, ids } = seeded
    await plantCheckIn(seeded, 0, results as CheckInResults, routeId)

    await save(ids[0]!, MET)

    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))
    expect(await planks(ids.slice(1))).toEqual(ids.slice(1).map(() => 33))
  })

  it('a route changed and changed back ends as if only the last save had happened', async () => {
    const { seriesId, ids } = await seed()
    const rest = ids.slice(1)
    await save(ids[0]!, [plankDone(30)])
    expect(await templateOf(seriesId)).toEqual(details({ plank: 33 }))

    await save(ids[0]!, [plankDone(30)], { routeId: 'alt' })
    expect(await planks(rest)).toEqual(rest.map(() => 30))
    expect(await Promise.all(rest.map(altOf))).toEqual(rest.map(() => 33))
    expect(await templateOf(seriesId)).toEqual(details({ alt: 33 }))

    await save(ids[0]!, [plankDone(10)])
    for (const id of rest) expect((await rowOf(id)).details).toEqual(details({ plank: 27 }))
    expect(await templateOf(seriesId)).toEqual(details({ plank: 27 }))
  })
})

describe('the rows it may not touch', () => {
  it("leaves another user's, past, completed and other series' rows alone", async () => {
    const { seriesId, ids } = await seed()
    const other = await seed({ userId: OTHER })
    const otherSeries = await seed()
    // Another user's row that names this series.
    const stray = await addRow(seriesId, startOf(9), details(), { userId: OTHER })
    const oneOff = await addRow(null, startOf(9), details())
    // Before this session, still pending; after it, but already started; completed.
    const earlier = await addRow(seriesId, startOf(-3), details())
    const started = await addRow(
      seriesId,
      new Date(startOf(0).getTime() + MS_PER_HOUR / 2),
      details(),
    )
    const completed = await addRow(seriesId, startOf(8), details(), { status: 'completed' })

    await save(ids[0]!, MET)

    const untouched = [...other.ids, ...otherSeries.ids, stray, oneOff, earlier, started, completed]
    for (const id of untouched) {
      const row = await rowOf(id)
      expect(row.details).toEqual(details())
      expect(row.updatedAt).toEqual(LONG_AGO)
    }
    expect(await templateOf(other.seriesId)).toEqual(details())
    expect(await templateOf(otherSeries.seriesId)).toEqual(details())
    expect(await plankOf(ids[1]!)).toBe(33)
    expect(plankIn(await templateOf(seriesId))).toBe(33)
  })

  it("another user's session and check-in on this series count for nothing", async () => {
    const { seriesId, ids } = await seed()
    // In the week before with less, and after it with a check-in.
    await addRow(seriesId, startOf(-3), details({ plank: 25 }), { userId: OTHER })
    const later = await addRow(seriesId, startOf(3), details(), { userId: OTHER })
    await db.insert(checkIns).values({
      userId: OTHER,
      eventId: later,
      seriesId,
      routeId: 'main',
      occurredAt: startOf(3),
      results: [...MET],
    })

    await save(ids[0]!, MET)

    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))
  })

  it('a check-in made ahead of time leaves the sessions before it alone', async () => {
    const { seriesId, ids } = await seed()

    // Wednesday's session, saved on the Sunday before Monday's.
    await save(ids[1]!, MET, { at: startOf(-1) })

    expect(await planks(ids.slice(0, 2))).toEqual([30, 30])
    expect(await planks(ids.slice(2))).toEqual(ids.slice(2).map(() => 33))
    expect(plankIn(await templateOf(seriesId))).toBe(33)
  })

  it('moves a fixed session: fixed holds its time, not its plan', async () => {
    const { seriesId, ids } = await seed()
    await db.update(events).set({ fixed: true }).where(eq(events.id, ids[1]!))

    await save(ids[0]!, MET)

    expect(await rowOf(ids[1]!)).toMatchObject({
      fixed: true,
      startAt: startOf(DAYS[1]!),
      details: details({ plank: 33, press: '22.5 lb' }),
    })
    expect(plankIn(await templateOf(seriesId))).toBe(33)
  })

  it('keeps a row edited between the read and the write', async () => {
    const { seriesId, ids } = await seed()
    const edit = details({ plank: 50, press: '35 lb' })
    const ran = justBefore(SESSION_WRITE, () =>
      db.update(events).set({ details: edit }).where(eq(events.id, ids[1]!)),
    )

    await save(ids[0]!, MET)

    expect(ran()).toBe(true)
    expect((await rowOf(ids[1]!)).details).toEqual(edit)
    expect(await plankOf(ids[2]!)).toBe(33)
    expect(plankIn(await templateOf(seriesId))).toBe(33)
  })

  it('keeps a row that left the series between the read and the write', async () => {
    const { ids } = await seed()
    const landed = justBefore(SERIES_WRITE, () =>
      db.update(events).set({ seriesId: null }).where(eq(events.id, ids[1]!)),
    )

    await save(ids[0]!, MET)

    expect(landed()).toBe(true)
    expect(await planks(ids.slice(1, 3))).toEqual([30, 33])
  })

  it('keeps a row checked in between the read and the write', async () => {
    const seeded = await seed()
    const { seriesId, ids } = seeded
    const ran = justBefore(SESSION_WRITE, () => plantCheckIn(seeded, 1, []))

    await save(ids[0]!, MET)

    expect(ran()).toBe(true)
    expect((await rowOf(ids[1]!)).details).toEqual(details())
    expect(await plankOf(ids[2]!)).toBe(33)
    expect(plankIn(await templateOf(seriesId))).toBe(33)
  })

  it('keeps a row completed between the read and the write', async () => {
    const { ids } = await seed()
    const ran = justBefore(SESSION_WRITE, async () => {
      await db.update(events).set({ status: 'completed' }).where(eq(events.id, ids[1]!))
    })

    await save(ids[0]!, MET)

    expect(ran()).toBe(true)
    expect((await rowOf(ids[1]!)).details).toEqual(details())
    expect(await plankOf(ids[2]!)).toBe(33)
  })

  /** The series changes to `change` just before its next write from here. */
  const changeSeries = (
    seriesId: string,
    change: Partial<typeof eventSeries.$inferInsert>,
    then: () => void = () => undefined,
  ) =>
    justBefore(SERIES_WRITE, async () => {
      await db.update(eventSeries).set(change).where(eq(eventSeries.id, seriesId))
      then()
    })

  it('reads again when the plan of the series changed between the read and the write', async () => {
    const { seriesId, ids } = await seed()
    const ran = changeSeries(seriesId, { details: marked(details({ plank: 50 }), 'plank') })

    await save(ids[0]!, MET)

    expect(ran()).toBe(true)
    // The new plank stands and reaches the sessions, the press takes its step.
    expect(await templateOf(seriesId)).toEqual(
      marked(details({ plank: 50, press: '22.5 lb' }), 'plank'),
    )
    for (const id of ids.slice(1)) {
      expect((await rowOf(id)).details).toEqual(details({ plank: 50, press: '22.5 lb' }))
    }
  })

  it('writes nothing for a check-in another save has replaced', async () => {
    const { seriesId, ids } = await seed()
    const ran = justBefore(SERIES_WRITE, async () => {
      await db.update(checkIns).set({ results: SKIPPED }).where(eq(checkIns.eventId, ids[0]!))
    })

    await save(ids[0]!, MET)

    expect(ran()).toBe(true)
    expect(await templateOf(seriesId)).toEqual(details())
    expect(await planks(ids)).toEqual(ids.map(() => 30))
  })

  it('reads again when the plan for one weekday changed between the read and the write', async () => {
    const { seriesId, ids } = await seed()
    const dayVariants = [{ weekday: FRIDAY, details: marked(details({ plank: 50 }), 'plank') }]
    const ran = changeSeries(seriesId, { dayVariants })

    await save(ids[0]!, MET)

    expect(ran()).toBe(true)
    const series = await seriesOf(seriesId)
    expect(series.details).toEqual(details({ plank: 33, press: '22.5 lb' }))
    expect(series.dayVariants).toEqual(dayVariants)
    expect(await planks([ids[1]!, ids[3]!, ids[4]!])).toEqual([33, 33, 33])
  })

  it('keeps the step when only a note of the series changed between the read and the write', async () => {
    const { seriesId, ids } = await seed()
    const withNote = (list: DetailBlock[]): DetailBlock[] => [
      { id: 'n', kind: 'note', text: 'Bring a towel', shared: false },
      ...list.slice(1),
    ]
    const ran = changeSeries(seriesId, { details: withNote(details()) })

    await save(ids[0]!, MET)

    expect(ran()).toBe(true)
    expect(await templateOf(seriesId)).toEqual(withNote(details({ plank: 33, press: '22.5 lb' })))
    for (const id of ids.slice(1)) {
      expect((await rowOf(id)).details).toEqual(details({ plank: 33, press: '22.5 lb' }))
    }
  })

  it('takes back a step whose write was still waiting when the check-in was corrected', async () => {
    const { seriesId, ids } = await seed()
    let held: Promise<unknown> = Promise.resolve()
    const landed = justBefore(SERIES_WRITE, async () => {
      held = db.batch([
        db.update(eventSeries).set({ title: 'Gym' }).where(eq(eventSeries.id, seriesId)),
        db.execute(sql`select pg_sleep(1)`),
      ])
      await untilWaiting('PgSleep')
    })

    const first = save(ids[0]!, MET)
    // The write of the first save, behind the row the other connection holds.
    await untilWaiting('transactionid')
    await save(ids[0]!, SKIPPED)
    await Promise.all([first, held])

    expect(landed()).toBe(true)
    expect(plankIn(await templateOf(seriesId))).toBe(30)
    expect(await planks(ids.slice(1, 3))).toEqual([30, 30])
  })

  it('gives up when the series changed twice: nothing moves and it is logged', async () => {
    const { seriesId, ids } = await seed()
    const planAt = (plank: number) => ({ details: marked(details({ plank }), 'plank') })
    let second = (): boolean => false
    const first = changeSeries(seriesId, planAt(50), () => {
      second = changeSeries(seriesId, planAt(55))
    })

    await save(ids[0]!, MET, { progressionFails: true })

    expect([first(), second()]).toEqual([true, true])
    expect(await templateOf(seriesId)).toEqual(planAt(55).details)
    for (const id of ids.slice(1)) expect((await rowOf(id)).details).toEqual(details())

    // Saving again reads the changed series: the press moves, the new plank stays.
    await save(ids[0]!, MET)
    expect(await templateOf(seriesId)).toEqual(
      marked(details({ plank: 55, press: '22.5 lb' }), 'plank'),
    )
    expect(await presses(ids.slice(1))).toEqual(ids.slice(1).map(() => '22.5 lb'))
  })
  it('writes no list the detail schema refuses', async () => {
    // Exactly at the size cap: a longer weight text goes over it, a new number does not.
    const { seriesId, ids } = await seed({ template: atSizeCap(details()) })
    const before = await snapshot(ids[0]!)

    await save(ids[0]!, [pressDone(10)])
    expect(await snapshot(ids[0]!)).toEqual(before)

    // A save keeps a stored item it leaves out, so this one starts from no check-in.
    await db.delete(checkIns).where(eq(checkIns.eventId, ids[0]!))
    await save(ids[0]!, [plankDone(30)])
    expect(await planks(ids.slice(1))).toEqual(ids.slice(1).map(() => 33))
    expect(plankIn(await templateOf(seriesId))).toBe(33)
  })
})

describe('stored details that no longer read', () => {
  /** A plan the rules would move, in a list the schema refuses. */
  const malformed = (): DetailBlock[] => [
    ...details(),
    { id: 'odd', kind: 'mystery' } as unknown as DetailBlock,
  ]

  it('one such session stops no other, and is never rewritten', async () => {
    const { seriesId, ids } = await seed()
    const noPlan = [{ id: 'ex', kind: 'exercise', shared: false, plan: {} }] as never
    const weekBefore = await addRow(seriesId, startOf(-2), noPlan)
    const upcoming = await addRow(seriesId, startOf(8), malformed())
    const upcomingNoPlan = await addRow(seriesId, startOf(10), noPlan)

    await save(ids[0]!, MET)

    expect(await planks(ids.slice(1))).toEqual(ids.slice(1).map(() => 33))
    expect(await templateOf(seriesId)).toEqual(details({ plank: 33, press: '22.5 lb' }))
    expect((await rowOf(upcoming)).details).toEqual(malformed())
    expect((await rowOf(weekBefore)).details).toEqual(noPlan)
    expect((await rowOf(upcomingNoPlan)).details).toEqual(noPlan)
  })

  it('such a weekday plan stays as it is while the others move', async () => {
    const dayVariants = [{ weekday: FRIDAY, details: malformed() }]
    const { seriesId, ids } = await seed({ dayVariants })

    await save(ids[0]!, MET)

    const series = await seriesOf(seriesId)
    expect(series.dayVariants).toEqual(dayVariants)
    expect(series.details).toEqual(details({ plank: 33, press: '22.5 lb' }))
    expect(await planks([ids[1]!, ids[3]!, ids[4]!])).toEqual([33, 33, 33])
  })

  it('a series whose own plan is such a list is left alone, weekdays that read move', async () => {
    const { seriesId, ids } = await seed({ friday: details({ plank: 20 }) })
    await db.update(eventSeries).set({ details: malformed() }).where(eq(eventSeries.id, seriesId))

    await save(ids[0]!, MET)
    expect(await templateOf(seriesId)).toEqual(malformed())
    expect(await planks(ids.slice(1, 4))).toEqual([30, 20, 30])

    await save(ids[2]!, [plankDone(20)])
    expect(await templateOf(seriesId)).toEqual(malformed())
    expect(plankIn(await fridayOf(seriesId))).toBe(22)
    expect(await planks(ids.slice(3, 6))).toEqual([30, 30, 22])
  })

  it('a list stored before blocks had a sharing flag still moves', async () => {
    const old = details()
    for (const block of old) Reflect.deleteProperty(block, 'shared')
    const { seriesId, ids } = await seed({ template: old })

    await save(ids[0]!, MET)

    expect(await planks(ids.slice(1))).toEqual(ids.slice(1).map(() => 33))
    expect(plankIn(await templateOf(seriesId))).toBe(33)
  })
})

describe('at most one step in seven days', () => {
  it('three met sessions a week move seconds, weight and move once a week', async () => {
    const wall: SessionItem = { ...PUSH_UP, name: 'Wall push-up' }
    const { ids } = await seed({ template: details({ plank: 100, extra: [wall] }) })
    const seen: (readonly [number, string | undefined, string | undefined])[] = []

    for (const id of ids) {
      const [plank, press] = [await plankOf(id), await pressOf(id)]
      seen.push([plank, press, (await itemOf(id, 'push')).variant])
      await save(id, [plankDone(plank), pressDone(10, press), pushDone(10)])
    }

    const week = [110, '22.5 lb', 'Incline push-up']
    const nextWeek = [121, '25 lb', 'Knee push-up']
    const lastWeek = [133, '27.5 lb', 'Push-up']
    expect(seen).toEqual([
      [100, '20 lb', undefined],
      ...[week, week, week],
      ...[nextWeek, nextWeek, nextWeek],
      ...[lastWeek, lastWeek],
    ])
  })

  // Monday 27 September 2027, 09:00 in Auckland, the day after its clocks went
  // forward: the Monday before began 167 hours earlier.
  it.each([
    ['at the same clock time a week before', Date.UTC(2027, 8, 19, 21), 36],
    ['an hour later in the day a week before', Date.UTC(2027, 8, 19, 22), 36],
    ['in the last minute of that day', Date.UTC(2027, 8, 20, 11, 59), 36],
    ['at the first minute of the day after it', Date.UTC(2027, 8, 20, 12), 33],
  ])('a session %s', async (_name, before, expected) => {
    const start = new Date(Date.UTC(2027, 8, 26, 20))
    const template = details({ plank: 33 })
    const seriesId = await addSeries({ template })
    await addRow(seriesId, new Date(before), details({ plank: 30 }))
    const today = await addRow(seriesId, start, template)
    const next = await addRow(seriesId, new Date(start.getTime() + 2 * MS_PER_DAY), template)

    await save(today, [plankDone(33), pressDone(10)])

    expect(await plankOf(next)).toBe(expected)
    expect(await templateOf(seriesId)).toEqual(details({ plank: expected, press: '22.5 lb' }))
  })

  it('another exercise under the same id does not hold the item back', async () => {
    const friday = details({ plank: 10 })
    Object.assign(itemIn(friday, 'plank'), { name: 'Side plank' })
    const { seriesId, ids } = await seed({ friday })

    // The Monday after a Friday at 10 seconds.
    await save(ids[3]!, [plankDone(30)])

    expect(plankIn(await templateOf(seriesId))).toBe(33)
    expect(await planks(ids.slice(4, 7))).toEqual([33, 10, 33])
    expect(await fridayOf(seriesId)).toEqual(friday)
  })

  it("a weekday's own lighter dose does not hold the other weekdays back", async () => {
    const friday = details({ plank: 20 })
    const { seriesId, ids } = await seed({ friday })

    // The Monday after a Friday at 20 seconds.
    await save(ids[3]!, [plankDone(30)])

    expect(await templateOf(seriesId)).toEqual(details({ plank: 33 }))
    expect(await planks(ids.slice(4, 7))).toEqual([33, 20, 33])
    expect(await fridayOf(seriesId)).toEqual(friday)
  })

  it("a weekday's own easier move does not hold the other weekdays back", async () => {
    const friday = details({ extra: [{ ...PUSH_UP, variant: 'Wall push-up' }] })
    const { seriesId, ids } = await seed({ template: details({ extra: [PUSH_UP] }), friday })

    await save(ids[3]!, [pushDone(10)])

    expect(itemIn(await templateOf(seriesId), 'push').variant).toBe('Close-grip push-up')
    expect((await itemOf(ids[4]!, 'push')).variant).toBe('Close-grip push-up')
    expect(await fridayOf(seriesId)).toEqual(friday)
    expect((await rowOf(ids[5]!)).details).toEqual(friday)
  })

  it('a session of the week made lighter by hand does not hold the item back', async () => {
    const { seriesId, ids } = await seed()
    await editSession(ids[1]!, details({ plank: 29 }))

    await save(ids[3]!, [plankDone(30)])

    expect(plankIn(await templateOf(seriesId))).toBe(33)
  })
})

describe('a series merged into another', () => {
  interface Halves {
    /** The Monday and Wednesday series: the merged series' own plan. */
    readonly gym: string
    /** The Friday series: a weekday plan of the merged series. */
    readonly pull: string
    /** One event id per entry of DAYS, in order, on the series of its day. */
    readonly ids: readonly string[]
  }

  const PULL = details({ plank: 60, press: '40 lb' })

  async function seedHalves(): Promise<Halves> {
    const gym = await addSeries({ weekdays: [MONDAY, WEDNESDAY] })
    const pull = await addSeries({ weekdays: [FRIDAY], template: PULL })
    const ids: string[] = []
    for (const [index, day] of DAYS.entries()) {
      const isPull = isFriday(index)
      ids.push(await addRow(isPull ? pull : gym, startOf(day), isPull ? PULL : details()))
    }
    return { gym, pull, ids }
  }

  /** The person merges these series, `day` days and three hours after the first session. */
  async function mergeOn(
    day: number,
    seriesIds: readonly string[],
  ): Promise<{ readonly id: string; readonly mergeId: string }> {
    playAt(new Date(startOf(day).getTime() + 3 * MS_PER_HOUR))
    const result = await mergeSeriesFor(OWNER, { seriesIds: [...seriesIds], title: 'Gym' })
    if (!('data' in result)) throw new Error(`the merge was refused: ${JSON.stringify(result)}`)
    return { id: result.data.seriesId, mergeId: result.data.mergeId }
  }

  const later = (day: number): SaveOptions => ({
    at: new Date(startOf(day).getTime() + 4 * MS_PER_HOUR),
  })

  it('a late check-in on a session it kept moves the merged series, not the merged-away one', async () => {
    const { gym, pull, ids } = await seedHalves()
    const { id } = await mergeOn(0, [gym, pull])
    const sources = [await seriesOf(gym), await seriesOf(pull)]
    expect((await rowOf(ids[0]!)).seriesId).toBe(gym)
    expect((await rowOf(ids[1]!)).seriesId).toBe(id)

    await save(ids[0]!, MET, later(0))

    expect(await templateOf(id)).toEqual(details({ plank: 33, press: '22.5 lb' }))
    expect(await planks(others(ids))).toEqual([33, 33, 33, 33, 33])
    expect(await fridayOf(id)).toEqual(PULL)
    expect(await planks(fridays(ids))).toEqual([60, 60, 60])
    expect([await seriesOf(gym), await seriesOf(pull)]).toEqual(sources)
  })

  it("a late check-in moves the weekday plan its own series became, and no other day's", async () => {
    const { gym, pull, ids } = await seedHalves()
    const { id } = await mergeOn(4, [gym, pull])

    await save(ids[2]!, [plankDone(60)], later(4))

    expect(plankIn(await fridayOf(id))).toBe(66)
    expect(await planks(fridays(ids))).toEqual([60, 66, 66])
    expect(await templateOf(id)).toEqual(details())
  })

  it('reaches the series a merged series was itself merged into', async () => {
    const { gym, pull, ids } = await seedHalves()
    const first = await mergeOn(0, [gym, pull])
    const run = await addSeries({ weekdays: [2] })
    const second = await mergeOn(0, [first.id, run])
    const middle = await seriesOf(first.id)

    await save(ids[0]!, MET, later(0))

    expect(plankIn(await templateOf(second.id))).toBe(33)
    expect(await plankOf(ids[1]!)).toBe(33)
    expect(await seriesOf(first.id)).toEqual(middle)
  })

  it('counts the week the merged-away series trained: no second step in seven days', async () => {
    const { gym, pull, ids } = await seedHalves()
    await save(ids[0]!, [plankDone(30)])
    const { id } = await mergeOn(0, [gym, pull])

    await save(ids[1]!, [plankDone(33)])

    expect(plankIn(await templateOf(id))).toBe(33)
    expect(await planks(others(ids))).toEqual([33, 33, 33, 33, 33])
  })

  it('a later session the merged-away series kept still stops an older one', async () => {
    const { gym, pull, ids } = await seedHalves()
    await save(ids[1]!, [plankDone(30)])
    const { id } = await mergeOn(2, [gym, pull])

    await save(ids[0]!, [plankDone(10)], later(2))

    expect(plankIn(await templateOf(id))).toBe(33)
    expect(await planks(ids.slice(3, 5))).toEqual([33, 33])
  })

  it('a merge that lands between the read and the write takes the step', async () => {
    const { gym, pull, ids } = await seedHalves()
    let id = ''
    const landed = justBefore(SERIES_WRITE, async () => {
      ;({ id } = await mergeOn(0, [gym, pull]))
    })

    await save(ids[0]!, MET)

    expect(landed()).toBe(true)
    expect(plankIn(await templateOf(gym))).toBe(30)
    expect(plankIn(await templateOf(id))).toBe(33)
    expect(await planks(others(ids))).toEqual([33, 33, 33, 33, 33])
  })

  it('a write that waited for a merge to commit leaves the merged-away series alone', async () => {
    const { gym, ids } = await seedHalves()
    const target = await addSeries({ weekdays: [MONDAY, WEDNESDAY] })
    // What a merge writes on a source, held uncommitted while the progression's write waits.
    let inFlight: Promise<unknown> = Promise.resolve()
    const landed = justBefore(SERIES_WRITE, async () => {
      inFlight = db.batch([
        db.update(eventSeries).set({ mergedIntoId: target }).where(eq(eventSeries.id, gym)),
        db.execute(sql`select pg_sleep(1)`),
      ])
      await untilWaiting('PgSleep')
    })

    await save(ids[0]!, [plankDone(30)])
    await inFlight

    expect(landed()).toBe(true)
    expect(plankIn(await templateOf(gym))).toBe(30)
    expect(plankIn(await templateOf(target))).toBe(33)
  })

  it('two series with the same plan share it once merged, and its one step a week', async () => {
    const { gym, ids } = await seedHalves()
    const same = await addSeries({ weekdays: [2] })
    const tuesday = await addRow(same, startOf(1), details())
    const { id } = await mergeOn(0, [gym, same])

    await save(ids[0]!, [plankDone(30)], later(0))
    expect(await plankOf(tuesday)).toBe(33)
    await save(tuesday, [plankDone(33)])

    expect((await seriesOf(id)).dayVariants).toEqual([])
    expect(plankIn(await templateOf(id))).toBe(33)
  })

  it('an Undo that lands between the read and the write leaves the step to the restored series', async () => {
    const { gym, pull, ids } = await seedHalves()
    const { id, mergeId } = await mergeOn(0, [gym, pull])
    expect((await rowOf(ids[1]!)).seriesId).toBe(id)
    let undone: unknown
    const landed = justBefore(SERIES_WRITE, async () => {
      undone = await undoSeriesMergeFor(OWNER, { mergeId })
    })

    await save(ids[1]!, MET)

    expect(landed()).toBe(true)
    expect(undone).toEqual({ data: { seriesIds: [gym, pull] } })
    expect((await rowOf(ids[1]!)).seriesId).toBe(gym)
    expect(await templateOf(gym)).toEqual(details({ plank: 33, press: '22.5 lb' }))
    expect(await planks(others(ids).slice(1))).toEqual([33, 33, 33, 33])
    expect(await templateOf(pull)).toEqual(PULL)
    expect(await planks(fridays(ids))).toEqual([60, 60, 60])
    expect(logger.error).not.toHaveBeenCalled()
  })

  it.each([
    { order: 'the sessions, then the series', first: isSessionsRead, second: isSeriesRead },
    { order: 'the series, then the sessions', first: isSeriesRead, second: isSessionsRead },
  ])("an Undo between the two reads ($order) never mixes the days' plans", async (reads) => {
    const { gym, pull, ids } = await seedHalves()
    const { mergeId } = await mergeOn(0, [gym, pull])
    let undone: unknown
    const landed = betweenReads(reads.first, reads.second, async () => {
      undone = await undoSeriesMergeFor(OWNER, { mergeId })
    })

    await save(ids[1]!, MET)

    expect(landed()).toBe(true)
    expect(undone).toEqual({ data: { seriesIds: [gym, pull] } })
    expect(await planks(fridays(ids))).toEqual([60, 60, 60])
    expect(await templateOf(pull)).toEqual(PULL)
    expect(await templateOf(gym)).toEqual(details({ plank: 33, press: '22.5 lb' }))
    expect(await planks(others(ids).slice(1))).toEqual([33, 33, 33, 33])
    expect(logger.error).not.toHaveBeenCalled()
  })

  // A check-in that earns no step still brings a session that lagged behind up to
  // the plan. The write is of sessions alone, and must notice a change as well.
  describe('a catch-up with no step', () => {
    const NEAR: CheckInResults = [plankDone(28)]

    /** Both series, with one later gym session at 27 seconds where the plan says 30. */
    async function seedLagging(): Promise<Halves & { readonly lagging: string }> {
      const halves = await seedHalves()
      const lagging = halves.ids[3]!
      await setPlan(lagging, { plank: 27 })
      return { ...halves, lagging }
    }

    it('is made when a merge lands just before the write', async () => {
      const { gym, pull, ids, lagging } = await seedLagging()
      const landed = justBefore(SESSION_WRITE, () => mergeOn(0, [gym, pull]))

      await save(ids[0]!, NEAR)

      expect(landed()).toBe(true)
      expect(await plankOf(lagging)).toBe(30)
    })

    it('is made when an Undo lands just before the write', async () => {
      const { gym, pull, ids, lagging } = await seedLagging()
      const { mergeId } = await mergeOn(0, [gym, pull])
      const landed = justBefore(SESSION_WRITE, () => undoSeriesMergeFor(OWNER, { mergeId }))

      await save(ids[1]!, NEAR)

      expect(landed()).toBe(true)
      expect((await rowOf(lagging)).seriesId).toBe(gym)
      expect(await plankOf(lagging)).toBe(30)
    })

    it('is made when an Undo between the reads leaves no session to plan', async () => {
      const { gym, pull, ids, lagging } = await seedLagging()
      const { mergeId } = await mergeOn(0, [gym, pull])
      const landed = betweenReads(isSeriesRead, isSessionsRead, () =>
        undoSeriesMergeFor(OWNER, { mergeId }),
      )

      await save(ids[1]!, NEAR)

      expect(landed()).toBe(true)
      expect(await plankOf(lagging)).toBe(30)
    })

    // The order of the Google import: it deletes a session, then adds one to the
    // same series, whose foreign key asks for the series row the save has locked.
    it('lets a session be added to the series while the save waits on another one', async () => {
      const { gym, ids, lagging } = await seedLagging()
      let sync: Promise<unknown> = Promise.resolve()
      const landed = justBefore(SESSION_WRITE, async () => {
        sync = db.batch([
          db.delete(events).where(eq(events.id, lagging)),
          db.execute(sql`select pg_sleep(1)`),
          db.insert(events).values({
            userId: OWNER,
            seriesId: gym,
            title: 'Gym',
            startAt: startOf(21),
            endAt: new Date(startOf(21).getTime() + MS_PER_HOUR),
            details: details(),
          }),
        ])
        await untilWaiting('PgSleep')
      })

      await save(ids[0]!, NEAR)

      expect(landed()).toBe(true)
      await expect(sync).resolves.toBeDefined()
    })

    it('is made when a note of the series changes just before the write', async () => {
      const { gym, ids, lagging } = await seedLagging()
      const [, plan] = details()
      const note: DetailBlock = { id: 'n', kind: 'note', text: 'Bring a towel', shared: false }
      const landed = justBefore(SESSION_WRITE, () =>
        db
          .update(eventSeries)
          .set({ details: [note, plan!] })
          .where(eq(eventSeries.id, gym)),
      )

      await save(ids[0]!, NEAR)

      expect(landed()).toBe(true)
      expect(await plankOf(lagging)).toBe(30)
    })
  })

  it('a step that lands before the batch of an Undo stands, and so does the merge', async () => {
    const { gym, pull, ids } = await seedHalves()
    const { id, mergeId } = await mergeOn(0, [gym, pull])
    let moved: unknown
    const landed = justBefore(UNDO_WRITE, async () => {
      await save(ids[0]!, MET, later(0))
      moved = await snapshot(ids[0]!)
    })

    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toEqual({
      error: SERIES_MERGE_UNDO_MOVED,
    })

    expect(landed()).toBe(true)
    expect(await snapshot(ids[0]!)).toEqual(moved)
    expect(plankIn(await templateOf(id))).toBe(33)
    expect((await seriesOf(gym)).mergedIntoId).toBe(id)
    expect((await seriesOf(pull)).mergedIntoId).toBe(id)
  })

  it('a step on the merged series closes Undo, a check-in that moves nothing does not', async () => {
    const { gym, pull, ids } = await seedHalves()
    const { id, mergeId } = await mergeOn(0, [gym, pull])

    await save(ids[0]!, SKIPPED, later(0))
    expect(await undoSeriesMergeFor(OWNER, { mergeId })).toHaveProperty('data')
    expect((await rowOf(ids[1]!)).seriesId).toBe(gym)

    const again = await mergeOn(0, [gym, pull])
    expect(again.id).not.toBe(id)
    await save(ids[0]!, MET, later(0))
    const moved = await snapshot(ids[0]!)

    expect(await undoSeriesMergeFor(OWNER, { mergeId: again.mergeId })).toEqual({
      error: SERIES_MERGE_UNDO_CLOSED,
    })
    expect(await snapshot(ids[0]!)).toEqual(moved)
  })
})

/** `base` padded with checklists until its JSON is exactly at the size cap. */
function atSizeCap(base: DetailBlock[]): DetailBlock[] {
  const ITEMS = 50
  const TEXT = 500
  const BLOCKS = 11
  const padding: DetailBlock[] = Array.from({ length: BLOCKS }, (_block, b) => ({
    id: `pad-${b}`,
    kind: 'checklist' as const,
    label: 'Pad',
    shared: false,
    items: Array.from({ length: ITEMS }, (_item, i) => ({
      id: `i${i}`,
      text: 'x',
      done: false,
    })),
  }))
  const list = [...base, ...padding]
  let room = MAX_DETAILS_CHARS - JSON.stringify(list).length
  for (const block of padding) {
    if (block.kind !== 'checklist') continue
    for (const item of block.items) {
      const added = Math.min(room, TEXT - item.text.length)
      item.text += 'x'.repeat(added)
      room -= added
    }
  }
  if (room !== 0 || !detailBlocksSchema.safeParse(list).success) {
    throw new Error('the padded details are not exactly at the cap')
  }
  return list
}
