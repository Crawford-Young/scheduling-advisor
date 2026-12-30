import { beforeAll, afterEach, describe, expect, it, vi } from 'vitest'

// Seeded walks of what a person does to a series and its sessions, each ending in
// "Every <Weekday>" saves, against a real Postgres (docs/agents/series-and-habits.md,
// "One weekday's rebuild"): what must hold after every save, whatever came before.
// Each walk then ends in one save that makes the whole series' sharing stricter in some
// parts. Its level, location and description are checked on every session, its plan on
// every session but those whose weekday's own list still shares it at their time.
// Every walk is told by its seed, so a failing one repeats.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { asc, eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { editedPlansOf } from '@/lib/edited-plans'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { zonedWallClock } from '@/lib/series-generation'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor } from '@/server/core/series-edit'
import { mergeSeriesFor } from '@/server/core/series-merge'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

const FIRST_SEED = 0
const SEEDS = 40
const STEPS = 12
const TIMEOUT_MS = 600_000
const OWNER = '71850000-0000-4000-8000-000000000002'
const CAL = 'walk@example.com'
/** The horizon passes the spring clock change of each zone but UTC. */
const ZONES = ['UTC', 'Europe/Berlin', 'America/New_York']
const NOW = Date.parse('2027-03-03T12:00:00Z')
const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const DAY_MINUTES = 1440
const SEED_STEP = 0x6d2b79f5
const UINT32 = 2 ** 32
/** Loosest first. */
const LEVELS = ['public', 'friends', 'busy', 'private']

type Row = typeof events.$inferSelect
type Series = typeof eventSeries.$inferSelect

interface Dice {
  readonly below: (limit: number) => number
  readonly pick: <T>(items: readonly T[]) => T
}

interface DaySave {
  readonly eventId: string
  readonly title?: string
  readonly startAt?: string
  readonly endAt?: string
  readonly allowFixed?: true
  readonly replaceEditedPlans?: readonly string[]
}

/** mulberry32: the same numbers for the same seed on every machine. */
function dice(seed: number): Dice {
  let state = Math.imul(seed + 1, SEED_STEP)
  const below = (limit: number): number => {
    state = (state + SEED_STEP) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / UINT32) * limit)
  }
  return { below, pick: (items) => items[below(items.length)]! }
}

function plan(holdSec: number, shared = false): DetailBlock[] {
  const dose = { kind: 'hold', holds: 3, holdSec } as const
  const items = [{ id: 'plank', name: 'Plank', dose, cues: ['Brace'] }]
  return [
    {
      id: 'ex',
      kind: 'exercise',
      shared,
      plan: { routes: [{ id: 'r', name: 'R', items }] },
    },
  ]
}

async function rowsOf(): Promise<Row[]> {
  return db
    .select()
    .from(events)
    .where(eq(events.userId, OWNER))
    .orderBy(asc(events.startAt), asc(events.seriesSlot), asc(events.title), asc(events.id))
}

async function seriesOf(id: string): Promise<Series> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  return row!
}

interface LocalTime {
  readonly key: string
  readonly weekday: number
  readonly minutes: number
}

function local(zone: string, at: Date): LocalTime {
  const { year, month, day, hour, minute } = zonedWallClock(zone, at)
  const date = new Date(Date.UTC(year, month, day))
  return {
    key: date.toISOString().slice(0, 10),
    weekday: date.getUTCDay(),
    minutes: hour * 60 + minute,
  }
}

async function seedSeries({ below, pick }: Dice, zone: string): Promise<string> {
  const some = [0, 1, 2, 3, 4, 5, 6].filter(() => below(2) === 0)
  const weekdays = some.length > 1 ? some : [1, 3, 5]
  const startMinutes = 480 + 30 * below(8)
  const extra = { slot: 1, startMinutes: 1020 + 30 * below(4), durationMin: 30 }
  const only = below(3) === 0 ? { weekdays: weekdays.slice(1) } : {}
  const created = await createSeriesFor(OWNER, {
    title: 'Swim',
    freq: 'weekly',
    weekdays,
    startMinutes,
    durationMin: 30,
    timeZone: zone,
    visibility: pick(LEVELS),
    fixed: below(10) === 0,
    details: plan(30),
    ...(below(2) === 0 && { slots: [{ ...extra, ...only }] }),
    ...(below(5) === 0 && { until: new Date(NOW + 30 * DAY_MS).toISOString() }),
  })
  if (!('data' in created)) throw new Error(JSON.stringify(created))
  const { id } = created.data
  const link = { userId: OWNER, calendarId: CAL, etag: 'etag' }
  if (below(8) === 0) {
    await db
      .insert(googleEventLinks)
      .values({ ...link, googleEventId: `series-${id}`, kind: 'series', seriesId: id })
    return id
  }
  if (below(5) !== 0) return id
  const other = await createSeriesFor(OWNER, {
    title: 'Row',
    freq: 'weekly',
    weekdays: weekdays.slice(0, 1 + below(weekdays.length)),
    startMinutes: 840,
    durationMin: 30,
    timeZone: zone,
    visibility: pick(LEVELS),
  })
  if (!('data' in other)) throw new Error(JSON.stringify(other))
  const merged = await mergeSeriesFor(OWNER, { seriesIds: [id, other.data.id], title: 'Both' })
  return 'data' in merged ? merged.data.seriesId : id
}

/** One thing a person, an import or the night does, to a session still to come. */
async function step({ below, pick }: Dice, row: Row): Promise<string> {
  const by = (minutes: number): object => ({
    startAt: new Date(row.startAt!.getTime() + minutes * MINUTE_MS).toISOString(),
    endAt: new Date(row.endAt!.getTime() + minutes * MINUTE_MS).toISOString(),
  })
  const kind = pick([
    'within',
    'across',
    'across',
    'across',
    'unrecorded',
    'deleted',
    'deleted',
    'title',
    'plan',
    'sharing',
    'checked in',
    'done',
    'fixed',
    'linked',
    'night',
  ])
  const edit = (fields: object) => updateEventFor(OWNER, { id: row.id, ...fields })
  const days = pick([-3, -2, -1, 1, 2, 3, 7])
  const minutes = 15 * (1 + below(8))
  if (kind === 'within') await edit(by(minutes))
  if (kind === 'across') await edit(by(days * DAY_MINUTES + pick([0, minutes])))
  if (kind === 'unrecorded') {
    const shift = (days * DAY_MINUTES + minutes) * MINUTE_MS
    await db
      .update(events)
      .set({
        startAt: new Date(row.startAt!.getTime() + shift),
        endAt: new Date(row.endAt!.getTime() + shift),
        movedFromAt: null,
      })
      .where(eq(events.id, row.id))
  }
  if (kind === 'deleted') await deleteEventFor(OWNER, { id: row.id })
  if (kind === 'title') await edit({ title: `Own ${below(100)}` })
  if (kind === 'plan') await edit({ details: plan(31 + below(60)) })
  if (kind === 'sharing') await edit({ visibility: pick(LEVELS) })
  if (kind === 'checked in') {
    await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId: row.id, occurredAt: new Date(), results: [] })
      .onConflictDoNothing()
  }
  if (kind === 'done') await edit({ status: 'completed' })
  if (kind === 'fixed') await edit({ fixed: !row.fixed })
  if (kind === 'linked') {
    const link = { userId: OWNER, calendarId: CAL, etag: 'etag', kind: 'event' as const }
    await db
      .insert(googleEventLinks)
      .values({ ...link, googleEventId: row.id, eventId: row.id })
      .onConflictDoNothing()
  }
  if (kind === 'night') {
    vi.setSystemTime(Date.now() + (1 + below(6)) * DAY_MS)
    await generateEvents(OWNER)
  }
  return kind
}

function daySave({ below, pick }: Dice, row: Row): DaySave {
  const kind = pick(['start', 'start', 'length', 'title', 'both'])
  const start =
    row.startAt!.getTime() + (kind === 'length' ? 0 : pick([-30, 30, 45, 90])) * MINUTE_MS
  const length = kind === 'length' ? pick([20, 45, 60]) : 30
  return {
    eventId: row.id,
    ...(kind !== 'start' && kind !== 'length' && { title: `Every ${below(100)}` }),
    ...(kind !== 'title' && {
      startAt: new Date(start).toISOString(),
      endAt: new Date(start + length * MINUTE_MS).toISOString(),
    }),
    ...(below(3) > 0 && { allowFixed: true }),
  }
}

async function attempt(save: DaySave): Promise<object> {
  return updateSeriesDayFor(OWNER, save)
}

/** The save, sent again as the dialog does when it names plans the save would replace. */
async function saved(save: DaySave): Promise<object> {
  const first = await attempt(save)
  const named = editedPlansOf(first)
  if (named === null) return first
  return attempt({ ...save, replaceEditedPlans: named.map(({ id }) => id) })
}

/** The session of each check-in: null once the person deleted it. */
async function answeredIds(): Promise<(string | null)[]> {
  const found = await db.select({ id: checkIns.eventId }).from(checkIns).orderBy(asc(checkIns.id))
  return found.map(({ id }) => id)
}

/** What holds after `save` was made from `edited`, whatever came before it. */
async function check(
  before: readonly Row[],
  answeredBefore: readonly (string | null)[],
  edited: Row,
  series: Series,
  save: DaySave,
) {
  const zone = series.timeZone!
  const now = new Date()
  const after = await rowsOf()
  const { weekday } = local(zone, edited.startAt!)
  const origin = (row: Row): LocalTime => local(zone, row.movedFromAt ?? row.startAt!)
  const ownDay = (row: Row): boolean =>
    row.seriesId === series.id && origin(row).weekday === weekday
  const stands = (row: Row): boolean => local(zone, row.startAt!).weekday === weekday
  const inSave = (row: Row): boolean =>
    row.seriesId === series.id &&
    row.seriesSlot === edited.seriesSlot &&
    row.startAt! > now &&
    row.status === 'pending' &&
    stands(row) &&
    ownDay(row)

  // Every row but the saved weekday's own, whole: none lost, none changed.
  const others = before.filter((row) => row.id !== edited.id && !inSave(row))
  const kept = after.filter((row) => others.some(({ id }) => id === row.id))
  expect(kept).toEqual(others)
  // No new one on another weekday, but on the day the edited session was moved from.
  const ids = new Set(before.map(({ id }) => id))
  const added = after.filter((row) => !ids.has(row.id))
  const former = ownDay(edited) ? null : origin(edited)
  expect(added.filter((row) => !stands(row)).map((row) => local(zone, row.startAt!).key)).toEqual(
    added.filter((row) => !stands(row)).map(() => former?.key),
  )
  expect(added.filter((row) => !stands(row)).length).toBeLessThan(2)
  // Every session checked in is still there.
  const answered = await answeredIds()
  expect(answered).toEqual(answeredBefore)
  if (save.startAt === undefined) return

  // One session for each of the weekday's days ahead, as planned, and beside it only
  // those that were there before: a kept one stays where it stood.
  const stored = await seriesOf(series.id)
  const { key: editedDay, minutes: time } = local(zone, new Date(save.startAt))
  const links = await db.select({ id: googleEventLinks.eventId }).from(googleEventLinks)
  const keptIds = new Set([...links.map(({ id }) => id), ...answered])
  const first = Date.now() + DAY_MS
  const last = Math.min(+stored.generatedThrough!, +(stored.until ?? stored.generatedThrough!))
  const isKept = (row: Row): boolean => keptIds.has(row.id) || row.fixed || row.status !== 'pending'
  const byDay = (rows: readonly Row[], key: string): Row[] =>
    rows.filter(
      (row) =>
        row.seriesId === series.id &&
        row.seriesSlot === edited.seriesSlot &&
        (row.movedFromAt === null
          ? stands(row) && local(zone, row.startAt!).key === key
          : origin(row).key === key),
    )
  for (let at = first; at < last - DAY_MS; at += DAY_MS) {
    const day = local(zone, new Date(at))
    if (day.weekday !== weekday) continue
    const sessions = byDay(after, day.key)
    const stood = byDay(before, day.key)
    // One moved here from another weekday is the saved one, beside the day's own.
    const cameHere = Number(former !== null && editedDay === day.key)
    const most = Math.max(1, stood.length + Number(stood.some(isKept))) + cameHere
    expect([day.key, sessions.length > 0, sessions.length <= most]).toEqual([day.key, true, true])
    for (const row of sessions) {
      if (!inSave(row) || isKept(row) || ids.has(row.id)) continue
      expect([day.key, local(zone, row.startAt!).minutes]).toEqual([day.key, time])
    }
  }
}

/**
 * The parts of its sharing in which a session is looser than its series: the level, the
 * location and the description of any session, and the plan of one whose weekday (the one
 * it stands on, or was moved from) has no list of its own that still shares it at its time.
 */
function looserParts(row: Row, series: Series): string[] {
  const listShares = (at: Date): boolean =>
    series.dayVariants.some(
      ({ weekday, slot = 0, details }) =>
        details?.some(({ shared }) => shared) === true &&
        slot === row.seriesSlot &&
        weekday === local(series.timeZone!, at).weekday,
    )
  const stillShared = listShares(row.startAt!) && listShares(row.movedFromAt ?? row.startAt!)
  const shares = ({ details }: Row | Series): boolean => details.some(({ shared }) => shared)
  return [
    ...(LEVELS.indexOf(row.visibility) < LEVELS.indexOf(series.visibility) ? ['level'] : []),
    ...(row.locationVisible && !series.locationVisible ? ['location'] : []),
    ...(row.descriptionVisible && !series.descriptionVisible ? ['description'] : []),
    ...(!stillShared && shares(row) && !shares(series) ? ['plan'] : []),
  ]
}

/**
 * Saves the series stricter in some parts: no session is looser in one that
 * `looserParts` checks, done and moved ones included. Whatever sharing the walk left is
 * set first: the series and every session open, then one session closed by hand, which
 * the save must leave closed. Rolls its own dice, so the walk before it stays as its seed
 * tells it. Returns the sessions the save had to make stricter.
 */
async function stricterSave({ below, pick }: Dice, id: string, trail: string): Promise<Row[]> {
  const sharing = (visibility: string, location: boolean, description: boolean, own: boolean) => ({
    id,
    visibility,
    locationVisible: location,
    descriptionVisible: description,
    details: plan(30, own),
    detailsSharedChanged: ['ex'],
  })
  expect(await updateSeriesFor(OWNER, sharing('public', true, true, true))).toHaveProperty('data')
  await db
    .update(events)
    .set({
      visibility: 'public',
      locationVisible: true,
      descriptionVisible: true,
      details: sql`jsonb_set(${events.details}, '{0,shared}', 'true')`,
    })
    .where(eq(events.seriesId, id))
  const closed = { visibility: 'private', locationVisible: false, descriptionVisible: false }
  const byHand = pick((await rowsOf()).filter((row) => row.seriesId === id))
  expect(await updateEventFor(OWNER, { id: byHand.id, ...closed })).toHaveProperty('data')
  const before = (await rowsOf()).filter((row) => row.seriesId === id)
  const save = sharing(pick(LEVELS), below(2) === 0, below(2) === 0, below(2) === 0)
  expect(await updateSeriesFor(OWNER, save)).toHaveProperty('data')

  const series = await seriesOf(id)
  const { visibility, locationVisible, descriptionVisible } = save
  expect(series).toMatchObject({ visibility, locationVisible, descriptionVisible })
  const after = await rowsOf()
  const sessions = after.filter((row) => before.some((stood) => stood.id === row.id))
  expect(sessions).toHaveLength(before.length)
  const looser = sessions.flatMap((row) =>
    looserParts(row, series).map((part) => `${part} ${row.startAt!.toISOString()} ${row.status}`),
  )
  const told = `${trail}\nSTRICTER ${JSON.stringify(save)}`
  expect(looser, told).toEqual([])
  expect(
    sessions.find((row) => row.id === byHand.id),
    told,
  ).toMatchObject(closed)
  return before.filter((row) => looserParts(row, series).length > 0)
}

interface Walked {
  readonly saves: number
  /** The sessions the last save had to make stricter. */
  readonly tightened: readonly Row[]
}

async function walk(seed: number): Promise<Walked> {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  await db.delete(users).where(eq(users.id, OWNER))
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-walk@example.test', name: 'W', username: 'pg-walk' })
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: CAL,
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
  const rolls = dice(seed)
  const id = await seedSeries(rolls, rolls.pick(ZONES))
  const trail: string[] = []
  let saves = 0
  for (let turn = 0; turn < STEPS; turn += 1) {
    const rows = await rowsOf()
    const ahead = rows.filter(
      (row) => row.seriesId === id && row.status === 'pending' && +row.startAt! > Date.now(),
    )
    if (ahead.length === 0) break
    // Near ones, so that several things happen to one week.
    const row = rolls.pick(ahead.slice(0, 14))
    if (turn % 4 !== 3) {
      trail.push(`${await step(rolls, row)} ${row.startAt!.toISOString()} #${row.seriesSlot}`)
      continue
    }
    const series = await seriesOf(id)
    const answered = await answeredIds()
    const save = daySave(rolls, row)
    trail.push(`SAVE ${row.startAt!.toISOString()} #${row.seriesSlot} ${JSON.stringify(save)}`)
    const answer = await saved(save)
    try {
      if ('data' in answer) {
        await check(rows, answered, row, series, save)
        saves += 1
      } else {
        expect(await rowsOf()).toEqual(rows)
      }
    } catch (error) {
      throw new Error(`walk ${seed}\n${trail.join('\n')}\n${(error as Error).message}`, {
        cause: error,
      })
    }
  }
  const story = `walk ${seed}\n${trail.join('\n')}`
  return { saves, tightened: await stricterSave(dice(seed + SEEDS), id, story) }
}

beforeAll(async () => {
  await resetDatabase()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('"Every <Weekday>" after any order of moves, deletions, check-ins and saves', () => {
  it(
    'leaves every other weekday as it was, and its own with one session a time; then a stricter save reaches its sessions, plans wherever the weekday’s own list does not still share them',
    async () => {
      const walks: Walked[] = []
      for (let seed = FIRST_SEED; seed < FIRST_SEED + SEEDS; seed += 1) walks.push(await walk(seed))
      expect(walks.reduce((sum, { saves }) => sum + saves, 0)).toBeGreaterThan(SEEDS)
      const tightened = walks.flatMap((walked) => walked.tightened)
      expect(tightened.filter(({ status }) => status === 'completed').length).toBeGreaterThan(0)
      expect(tightened.filter(({ movedFromAt }) => movedFromAt !== null).length).toBeGreaterThan(0)
    },
    TIMEOUT_MS,
  )
})
