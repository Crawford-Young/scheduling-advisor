import { asc, eq } from 'drizzle-orm'
import { expect, vi } from 'vitest'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { wallClockToUtc } from '@/lib/series-generation'
import type { Sharing } from '@/lib/sharing-strictness'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'

// One daily evening series and its sessions, for the tests of how sharing
// reaches them. Sessions are named by how many days from today they are, on
// the series' own calendar.

export const OWNER = '5a000000-0000-4000-8000-000000001101'
const ZONE = 'America/New_York'
const MINUTES_PER_HOUR = 60
const HOUR_MS = 3_600_000
const DAY_MS = 86_400_000
/** 22:00 in New York is the next day in UTC: a day read there would be the wrong one. */
export const START_HOUR = 22
/** 18:00 is the same day in both, so an edit to it moves the session's UTC day. */
export const NEW_HOUR = 18
export const NEW_START_MINUTES = NEW_HOUR * MINUTES_PER_HOUR
const NOON_HOUR = 12
/** The two sessions before today, the second one done. */
export const PAST = -5
export const PAST_DONE = -4

export function note(id: string, shared: boolean): Extract<DetailBlock, { kind: 'note' }> {
  return { id, kind: 'note', text: `Text ${id}`, shared }
}

/** What the series shares unless a test says otherwise. */
export const FRIENDS: Sharing = {
  visibility: 'friends',
  locationVisible: true,
  descriptionVisible: true,
  details: [note('n1', true), note('n2', true)],
}

const dayFormat = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, dateStyle: 'short' })

/** The day of `instant` in New York, as midnight UTC of that date. */
function localDay(instant: Date): Date {
  return new Date(`${dayFormat.format(instant)}T00:00:00.000Z`)
}

const TODAY = localDay(new Date())

/** `hour` in New York, `day` days from today. */
export function at(day: number, hour: number): Date {
  const date = new Date(TODAY.getTime() + day * DAY_MS)
  return wallClockToUtc(
    ZONE,
    date.getUTCFullYear(),
    date.getUTCMonth(),
    date.getUTCDate(),
    hour,
    0,
    0,
    0,
  )
}

/**
 * Noon today in New York, for the rest of a file. Between 18:00 and 22:00 there
 * a series given the earlier time has none left today, so it has one session less.
 */
export function pinToNoon(): void {
  vi.useFakeTimers({ toFake: ['Date'], now: at(0, NOON_HOUR) })
}

export function weekdayOf(day: number): number {
  return new Date(TODAY.getTime() + day * DAY_MS).getUTCDay()
}

export function dayOf(instant: Date): number {
  return Math.round((localDay(instant).getTime() - TODAY.getTime()) / DAY_MS)
}

export async function resetOwner(): Promise<void> {
  await resetDatabase()
  await db.insert(users).values({
    id: OWNER,
    email: 'pg-sharing-hand@example.test',
    name: 'Owner',
    username: 'pg_sharing_hand',
  })
}

type EventRow = (typeof events)['$inferSelect']
type EventInsert = (typeof events)['$inferInsert']

interface Seeded {
  /** What the series shares, over `FRIENDS`. */
  readonly series?: Partial<Sharing>
  /** What a person set on one session after it was generated, by its day. */
  readonly byHand?: Readonly<Record<number, Partial<EventInsert>>>
  /** Sessions a check-in names, by their day. */
  readonly checkedIn?: readonly number[]
  /** Sessions a Google link names, by their day: each moved there from the day before. */
  readonly linked?: readonly number[]
}

/** The series, two sessions in the past, and the coming weeks as the sweep generates them. */
export async function seedSeries(seeded: Seeded = {}): Promise<string> {
  // One series at a time: the sweep generates every series its owner has.
  await db.delete(events).where(eq(events.userId, OWNER))
  await db.delete(eventSeries).where(eq(eventSeries.userId, OWNER))
  // Its links go with it.
  await db.delete(googleImportCalendars).where(eq(googleImportCalendars.userId, OWNER))
  const { details, ...levels } = { ...FRIENDS, ...seeded.series }
  const filled = {
    userId: OWNER,
    title: 'Evening walk',
    description: 'Round the park',
    location: 'Park gate',
    ...levels,
    details: [...details],
  }
  const [series] = await db
    .insert(eventSeries)
    .values({
      ...filled,
      freq: 'daily',
      startMinutes: START_HOUR * MINUTES_PER_HOUR,
      durationMin: MINUTES_PER_HOUR,
      timeZone: ZONE,
    })
    .returning({ id: eventSeries.id })
  const seriesId = series!.id
  await generateEvents(OWNER)
  await db.insert(events).values(
    [PAST, PAST_DONE].map((day) => ({
      ...filled,
      seriesId,
      startAt: at(day, START_HOUR),
      endAt: new Date(at(day, START_HOUR).getTime() + HOUR_MS),
      status: day === PAST_DONE ? ('completed' as const) : ('pending' as const),
    })),
  )
  for (const [day, change] of Object.entries(seeded.byHand ?? {})) {
    await db
      .update(events)
      .set(change)
      .where(eq(events.id, (await sessionOn(seriesId, Number(day))).id))
  }
  for (const day of seeded.checkedIn ?? []) {
    const session = await sessionOn(seriesId, day)
    await db.insert(checkIns).values({
      userId: OWNER,
      eventId: session.id,
      seriesId,
      occurredAt: session.startAt!,
      results: [{ itemId: 'warm-up', status: 'done' }],
    })
  }
  if (seeded.linked !== undefined) await linkSessions(seriesId, seeded.linked)
  return seriesId
}

/** The series as one imported from Google, where the session on each of `days` was moved to its day. */
async function linkSessions(seriesId: string, days: readonly number[]): Promise<void> {
  const calendarId = 'calendar@example.test'
  const master = 'master-1'
  await db
    .insert(googleImportCalendars)
    .values({ userId: OWNER, calendarId, summary: 'Walks', accessRole: 'owner' })
  const link = { userId: OWNER, calendarId, etag: '"1"' }
  await db
    .insert(googleEventLinks)
    .values({ ...link, googleEventId: master, kind: 'series', seriesId })
  for (const day of days) {
    await db.insert(googleEventLinks).values({
      ...link,
      googleEventId: `${master}-${day}`,
      recurringEventId: master,
      originalStartAt: at(day - 1, START_HOUR),
      kind: 'override',
      eventId: (await sessionOn(seriesId, day)).id,
    })
  }
}

export async function sessionsOf(seriesId: string): Promise<EventRow[]> {
  return db.select().from(events).where(eq(events.seriesId, seriesId)).orderBy(asc(events.startAt))
}

export async function seriesRow(seriesId: string): Promise<(typeof eventSeries)['$inferSelect']> {
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  return series!
}

/** The one session on `day`: none, or two, is a mistake wherever this is asked. */
export async function sessionOn(seriesId: string, day: number): Promise<EventRow> {
  const found = (await sessionsOf(seriesId)).filter((row) => dayOf(row.startAt!) === day)
  expect(found, `sessions on day ${day}`).toHaveLength(1)
  return found[0]!
}

/** A row's or a series' sharing in one line: its level, then each part it shares. */
export function shares(row: Sharing): string {
  return [
    row.visibility,
    ...(row.locationVisible ? ['location'] : []),
    ...(row.descriptionVisible ? ['description'] : []),
    ...row.details.filter((block) => block.shared).map((block) => block.id),
  ].join(' ')
}

/** What the session on each of `days` shares. */
export async function sharesOn(
  seriesId: string,
  days: readonly number[],
): Promise<Record<number, string>> {
  const shown: Record<number, string> = {}
  for (const day of days) shown[day] = shares(await sessionOn(seriesId, day))
  return shown
}
