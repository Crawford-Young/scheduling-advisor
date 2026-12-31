// One person's imported series, driven through the real sync, the person's own
// writes and the nightly fill, for the tests of the sharing chosen for a
// session (cybond-specs#64). Each suite mocks `server-only`, `next/cache` and
// the Google read client itself.

import { eq, sql } from 'drizzle-orm'
import { expect, vi } from 'vitest'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import { restoreImport } from '@/server/google-import/manage'
import { syncGoogleCalendar } from '@/server/google-import/sync'
import * as google from '@/server/services/impl/google-calendar-read'
import { resetDatabase } from '../e2e/support/database'
import { restoreFetch, statementsOf } from './support/race'

export const OWNER = '64000000-0000-4000-8000-000000000064'
const CAL = 'person@example.com'
export const NEW_YORK = 'America/New_York'
export const LOS_ANGELES = 'America/Los_Angeles'
export const TOKYO = 'Asia/Tokyo'
export const PARIS = 'Europe/Paris'
const MINUTE = 60_000
export const HOUR = 60 * MINUTE
export const DAY = 24 * HOUR
export const WEEK = 7 * DAY
/** A Tuesday, before that day's 09:00 New York session. */
export const START = Date.parse('2027-01-05T12:00:00Z')
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const
export const SU = 0
export const MO = 1
export const TU = 2
export const WE = 3
export const TH = 4
export const FR = 5
export const SA = 6
/** Every series begins here or on its first day after, weeks before any clock of a test. */
const SERIES_BEGINS = '2026-12-01'
const NOTE_ID = 'n1'
export const NOTE: DetailBlock = { id: NOTE_ID, kind: 'note', text: 'Bring water', shared: true }

export interface Rule {
  readonly zone: string
  readonly hour: number
  readonly freq: 'WEEKLY' | 'DAILY' | 'MONTHLY'
  /** Weekly: the days, Sunday 0. */
  readonly days: readonly number[]
  /** Monthly: the day of the month. */
  readonly monthDay: number
  readonly title: string
  readonly count?: number
}

export const RULE: Rule = {
  zone: NEW_YORK,
  hour: 9,
  freq: 'WEEKLY',
  days: [TU],
  monthDay: 12,
  title: 'Swim',
}

export function weekly(days: readonly number[], rest: Partial<Rule> = {}): Rule {
  return { ...RULE, ...rest, days }
}

export type Random = () => number

/** The same numbers for the same seed. */
export function seeded(seed: number): Random {
  let state = Math.imul(seed, 2654435761) >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32
  }
}

export const pick = <T>(random: Random, from: readonly T[]): T =>
  from[Math.floor(random() * from.length)]!

/** The clock every call below runs at. */
export const clock = { now: START }

/** `zone`'s wall clock at `at`, as if it were UTC. */
function wall(zone: string, at: number): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
  }).formatToParts(at)
  const of = (type: string): number => Number(parts.find((part) => part.type === type)!.value)
  return Date.UTC(of('year'), of('month') - 1, of('day'), of('hour'), of('minute'))
}

/** The instant of `hour` on `date` in `zone`. */
export function instant(zone: string, date: string, hour: number): number {
  const local = Date.parse(`${date}T00:00:00Z`) + hour * HOUR
  const offset = (at: number): number => wall(zone, at) - at
  return local - offset(local - offset(local))
}

export function dateIn(zone: string, at: number): string {
  return new Date(wall(zone, at)).toISOString().slice(0, 10)
}

export function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10)
}

export function onRule(rule: Rule, date: string): boolean {
  if (rule.freq === 'DAILY') return true
  if (rule.freq === 'MONTHLY') return Number(date.slice(8)) === rule.monthDay
  return rule.days.includes(new Date(`${date}T00:00:00Z`).getUTCDay())
}

const iso = (at: number): string => new Date(at).toISOString().replace('.000Z', 'Z')

let stamp = 0
const etag = (): string => `"${(stamp += 1)}"`

export function master(rule: Rule): google.GoogleEvent {
  let first = SERIES_BEGINS
  while (!onRule(rule, first)) first = addDays(first, 1)
  const at = instant(rule.zone, first, rule.hour)
  const by =
    rule.freq === 'WEEKLY' ? `;BYDAY=${rule.days.map((day) => WEEKDAYS[day]).join(',')}` : ''
  const count = rule.count === undefined ? '' : `;COUNT=${rule.count}`
  return {
    id: 'swim',
    etag: etag(),
    status: 'confirmed',
    summary: rule.title,
    location: 'The pool',
    description: 'Two lengths',
    iCalUID: 'swim@example',
    start: { dateTime: iso(at), timeZone: rule.zone },
    end: { dateTime: iso(at + HOUR), timeZone: rule.zone },
    recurrence: [`RRULE:FREQ=${rule.freq}${by}${count}`],
  }
}

/** One session's own item: moved to `to`, or cancelled when null. */
export function exception(rule: Rule, date: string, to: number | null): google.GoogleEvent {
  const original = instant(rule.zone, date, rule.hour)
  const base = {
    id: `swim_${iso(original).replace(/[-:]/g, '')}`,
    etag: etag(),
    recurringEventId: 'swim',
    originalStartTime: { dateTime: iso(original), timeZone: rule.zone },
  }
  if (to === null) return { ...base, status: 'cancelled' }
  return {
    ...base,
    status: 'confirmed',
    summary: rule.title,
    iCalUID: 'swim@example',
    start: { dateTime: iso(to) },
    end: { dateTime: iso(to + HOUR) },
  }
}

export async function at<T>(run: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'], now: clock.now })
  try {
    return await run()
  } finally {
    vi.useRealTimers()
  }
}

export async function createOwner(): Promise<void> {
  await resetDatabase()
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-64@example.test', name: 'Owner', username: 'pg_64' })
}

/** An empty calendar at `now`. */
export async function reset(now: number = START): Promise<void> {
  clock.now = now
  vi.mocked(google.listGoogleCalendars).mockResolvedValue([])
  vi.mocked(google.listGoogleEventsByUid).mockResolvedValue([])
  vi.mocked(google.listGoogleInstances).mockResolvedValue([])
  await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: CAL,
    timeZone: NEW_YORK,
    accessRole: 'owner',
    selected: true,
  })
}

function listing(items: readonly google.GoogleEvent[]): void {
  vi.mocked(google.listGoogleEvents).mockResolvedValueOnce({
    kind: 'events',
    // Google lists an item once, as it last stands.
    events: [...new Map(items.map((item) => [item.id, item])).values()],
    nextSyncToken: etag(),
  })
}

/** One sync run listing `items`, and its outcome. */
export async function trySync(items: readonly google.GoogleEvent[], full = false) {
  if (full) await db.update(googleImportCalendars).set({ syncToken: null })
  listing(items)
  return at(() => syncGoogleCalendar(OWNER, CAL, new Date(clock.now)))
}

export async function sync(items: readonly google.GoogleEvent[], full = false): Promise<void> {
  expect(await trySync(items, full)).toMatchObject({ kind: 'synced' })
}

/** The first import of `rule`, then the series and every session shared in full. */
export async function importShared(
  rule: Rule,
  now: number = START,
  level: Visibility = 'public',
): Promise<void> {
  await reset(now)
  await sync([master(rule)])
  const open = {
    visibility: level,
    locationVisible: true,
    descriptionVisible: true,
    details: [NOTE],
  }
  await db.update(eventSeries).set(open).where(eq(eventSeries.userId, OWNER))
  await db.update(events).set(open).where(eq(events.userId, OWNER))
}

export async function fill(): Promise<number> {
  return at(() => generateEvents(OWNER))
}

export interface Row {
  readonly id: string
  readonly at: number
  readonly level: Visibility
  readonly location: boolean
  readonly description: boolean
  readonly note: boolean
  readonly linked: boolean
}

/** Every session still to come, earliest first. */
export async function upcoming(): Promise<Row[]> {
  const rows = await db.select().from(events).where(eq(events.userId, OWNER))
  const links = await db.select().from(googleEventLinks).where(eq(googleEventLinks.userId, OWNER))
  const linked = new Set(links.map((link) => link.eventId))
  return rows
    .filter((row) => row.startAt!.getTime() > clock.now)
    .sort((a, b) => a.startAt!.getTime() - b.startAt!.getTime())
    .map((row) => ({
      id: row.id,
      at: row.startAt!.getTime(),
      level: row.visibility,
      location: row.locationVisible,
      description: row.descriptionVisible,
      note: row.details.some((block) => block.shared),
      linked: linked.has(row.id),
    }))
}

/**
 * The upcoming sessions not shared in full, by their date in `zone`: the bare
 * date is private with its place hidden, anything else says what it shares.
 */
export async function closed(zone: string = NEW_YORK): Promise<string[]> {
  return (await upcoming())
    .filter((row) => row.level !== 'public' || !row.location)
    .map((row) => {
      const date = dateIn(zone, row.at)
      if (row.level === 'private' && !row.location) return date
      return `${date} ${row.level}${row.location ? ' with place' : ''}`
    })
}

export async function rowOn(date: string, zone: string = NEW_YORK): Promise<Row> {
  const found = (await upcoming()).filter((row) => dateIn(zone, row.at) === date)
  expect(found, `sessions on ${date}`).toHaveLength(1)
  return found[0]!
}

export async function edit(id: string, fields: object): Promise<void> {
  const result = await at(() => updateEventFor(OWNER, { id, ...fields }))
  expect(result).not.toHaveProperty('error')
}

export async function hide(date: string, zone: string = NEW_YORK): Promise<void> {
  const { id } = await rowOn(date, zone)
  await edit(id, { visibility: 'private', locationVisible: false })
}

export async function show(date: string, zone: string = NEW_YORK): Promise<void> {
  const { id } = await rowOn(date, zone)
  await edit(id, { visibility: 'public', locationVisible: true })
}

export async function remove(date: string, zone: string = NEW_YORK): Promise<void> {
  const { id } = await rowOn(date, zone)
  expect(await at(() => deleteEventFor(OWNER, { id }))).not.toHaveProperty('error')
}

/** The dates of every session still to come, in `zone`. */
export async function dates(zone: string = NEW_YORK): Promise<string[]> {
  return (await upcoming()).map((row) => dateIn(zone, row.at))
}

/** Restore in Settings: the sessions the person deleted are back. */
export async function restoreDeleted(): Promise<void> {
  await at(() => restoreImport(OWNER, CAL, new Date(clock.now)))
}

export async function seriesRow(): Promise<typeof eventSeries.$inferSelect> {
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.userId, OWNER))
  return series!
}

/** The person's own save on the Events page. */
export async function saveSeries(fields: object) {
  const { id } = await seriesRow()
  return at(() => updateSeriesFor(OWNER, { id, ...fields }))
}

export interface Choice {
  readonly original: string
  readonly zone: string
  readonly slot: number
  readonly onRule: boolean
  readonly visibility: Visibility | null
  readonly locationHidden: boolean
  readonly descriptionHidden: boolean
  readonly hiddenBlockIds: readonly string[]
}

/** The stored choices, read with plain SQL, earliest original first. */
export async function choices(): Promise<Choice[]> {
  const result = await db.execute(sql`
    select to_char(original_start_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') as "original",
      time_zone as "zone", series_slot as "slot", on_rule as "onRule", visibility,
      location_hidden as "locationHidden", description_hidden as "descriptionHidden",
      hidden_block_ids as "hiddenBlockIds"
    from session_sharing_choices
    order by original_start_at, series_slot`)
  return result.rows as unknown as Choice[]
}

/**
 * Runs `change` once, just before the first request `picks` matches is sent:
 * after every read in front of a write, and before the write. Answers whether
 * it ran; `restoreFetch()` puts the plain fetch back.
 */
export function beforeRequest(
  picks: (statements: readonly string[], batch: boolean) => boolean,
  change: () => Promise<unknown>,
): () => boolean {
  const send = globalThis.fetch
  let ran = false
  globalThis.fetch = async (input, init) => {
    const statements = statementsOf(init)
    const batch = typeof init?.body === 'string' && init.body.startsWith('{"queries"')
    if (statements.length > 0 && picks(statements, batch)) {
      globalThis.fetch = send
      await change()
      ran = true
    }
    return send(input, init)
  }
  return () => ran
}

export { restoreFetch }
