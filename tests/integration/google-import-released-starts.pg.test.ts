import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// What an ended copy of a meeting still fills (#900, released-starts.ts),
// against a real Postgres. Each condition of those joins keeps one planted row
// or slot out, every one at its own time, so a condition that goes names itself
// in the diff. What the sweep and a rule edit do with them:
// google-import-sync.pg.test.ts.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import {
  checkIns,
  events,
  eventSeries,
  googleEventLinks,
  googleImportCalendars,
  users,
} from '@/db/schema'
import { DESELECTED_ETAG } from '@/lib/google-import'
import {
  importedAllDaySpans,
  importedFixedRows,
  importedSkipSlots,
  keptInstanceStarts,
} from '@/server/google-import/skip-slots'
import { updateSeriesFor } from '@/server/core/series'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'
import { recordSql, restoreFetch } from './support/race'

const OWNER = '8d000000-0000-4000-8000-00000000008d'
const STRANGER = '8e000000-0000-4000-8000-00000000008e'
// Two members of one shared calendar: the same calendar id, Google ids and iCalUIDs.
const CAL = 'shared@example.test'
const WORK = 'work@example.test'
const UID = 'standup@google.com'
const ENDED_MASTER = 'm1'
const RELEASED_AT = new Date('2027-01-05T12:00:00Z')
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS
/** Noon on the `n`th day from here: a time of its own for each planted row and slot. */
const dayAt = (n: number): Date =>
  new Date(Math.ceil(Date.now() / DAY_MS) * DAY_MS + n * DAY_MS + 12 * HOUR_MS)

type NewLink = typeof googleEventLinks.$inferInsert

async function newSeries(userId = OWNER): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({ userId, title: 'Standup', freq: 'daily', startMinutes: 720, durationMin: 60 })
    .returning({ id: eventSeries.id })
  return row!.id
}

/** A row fixed by the person, so both reads would hold it. */
async function newRow(seriesId: string | null, startAt: Date, userId = OWNER): Promise<string> {
  const endAt = new Date(startAt.getTime() + HOUR_MS)
  const [row] = await db
    .insert(events)
    .values({ userId, seriesId, title: 'Standup', startAt, endAt, fixed: true })
    .returning({ id: events.id })
  return row!.id
}

async function checkIn(eventId: string | null, seriesId: string, userId = OWNER): Promise<void> {
  await db
    .insert(checkIns)
    .values({ userId, eventId, seriesId, occurredAt: RELEASED_AT, results: [] })
}

async function newLink(
  fields: Partial<NewLink> & Pick<NewLink, 'googleEventId' | 'kind'>,
): Promise<void> {
  await db.insert(googleEventLinks).values({
    userId: OWNER,
    calendarId: CAL,
    etag: '"1"',
    state: 'detached',
    icalUid: UID,
    ...fields,
  })
}

/** A master link Google's delete released. */
const endedMaster = (googleEventId: string, seriesId: string, fields: Partial<NewLink> = {}) =>
  newLink({ googleEventId, kind: 'series', seriesId, releasedAt: RELEASED_AT, ...fields })

let overrides = 0
/** An override link that still owns its slot, its row deleted. */
const newOverride = (recurringEventId: string, slot: Date, fields: Partial<NewLink> = {}) =>
  newLink({
    googleEventId: `override-${++overrides}`,
    kind: 'override',
    recurringEventId,
    originalStartAt: slot,
    ...fields,
  })

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  await db.delete(users)
  await db.insert(users).values([
    { id: OWNER, email: 'owner@example.test' },
    { id: STRANGER, email: 'stranger@example.test' },
  ])
  await db.insert(googleImportCalendars).values(
    [
      { userId: OWNER, calendarId: CAL },
      { userId: OWNER, calendarId: WORK },
      { userId: STRANGER, calendarId: CAL },
    ].map((calendar) => ({ ...calendar, summary: 'Standup', accessRole: 'owner' as const })),
  )
})

const sorted = (dates: readonly Date[]): string[] => dates.map((date) => date.toISOString()).sort()
const instants = (starts: ReadonlySet<number> | undefined): string[] =>
  sorted([...(starts ?? [])].map((ms) => new Date(ms)))

describe('what an ended copy of a meeting still fills', () => {
  let live: string
  let ended: string

  /** The meeting, live from WORK, and the copy of it Google ended in CAL. */
  beforeEach(async () => {
    live = await newSeries()
    ended = await newSeries()
    await newLink({
      googleEventId: 'm2',
      kind: 'series',
      calendarId: WORK,
      seriesId: live,
      state: 'active',
    })
    await endedMaster(ENDED_MASTER, ended)
  })

  it('is its upcoming rows and its checked-in ones: no other series’, person’s or past row', async () => {
    const own = dayAt(1)
    const checkedIn = dayAt(2)
    await newRow(ended, own)
    await checkIn(await newRow(null, checkedIn), ended)

    // Past, or another person's row in the series.
    await newRow(ended, new Date(Date.now() - DAY_MS))
    await newRow(ended, dayAt(3), STRANGER)
    // One-offs: with no check-in, one of another series, or one another person made.
    await checkIn(null, ended)
    await newRow(null, dayAt(4))
    const other = await newSeries()
    await checkIn(await newRow(null, dayAt(5)), other)
    await checkIn(await newRow(null, dayAt(6)), ended, STRANGER)
    // Checked in under the ended series, in another one since.
    await checkIn(await newRow(other, dayAt(7)), ended)
    // Another meeting Google ended, and a copy a deselected calendar released.
    await endedMaster('m3', other, { icalUid: 'other@google.com' })
    const deselected = await newSeries()
    await endedMaster('m4', deselected, { etag: DESELECTED_ETAG })
    await newRow(deselected, dayAt(8))
    // A copy held twice from before #377, which Google still lists.
    const twin = await newSeries()
    await newLink({ googleEventId: 'm5', kind: 'series', seriesId: twin, state: 'active' })
    await newRow(twin, dayAt(9))

    const kept = await keptInstanceStarts(OWNER)
    expect(instants(kept.get(live))).toEqual(sorted([own, checkedIn]))
    // The ended series is no other copy of itself.
    expect(kept.has(ended)).toBe(false)
    expect(instants((await importedSkipSlots(OWNER, importedFixedRows(OWNER))).get(live))).toEqual(
      sorted([own, checkedIn]),
    )
  })

  it('is the span of its all-day rows, one under way too, never one that is over', async () => {
    const hours = (n: number): Date => new Date(Date.now() + n * HOUR_MS)
    const underWay = { allDay: true, startAt: hours(-30), endAt: hours(40) }
    const ahead = { allDay: true, startAt: hours(50), endAt: hours(74) }
    const over = { allDay: true, startAt: hours(-60), endAt: hours(-36) }
    // A timed row holds the day it starts on, and this one has started.
    const timed = { allDay: false, startAt: hours(-1), endAt: hours(1) }
    for (const span of [underWay, ahead, over, timed])
      await db
        .update(events)
        .set(span)
        .where(eq(events.id, await newRow(ended, span.startAt)))

    const spans = (await importedAllDaySpans(importedFixedRows(OWNER))).get(live)
    expect(sorted(spans!.map((span) => span.startAt))).toEqual(
      sorted([underWay.startAt, ahead.startAt]),
    )
    expect((await importedSkipSlots(OWNER, importedFixedRows(OWNER))).get(live)).toEqual(new Set())
    expect(instants((await keptInstanceStarts(OWNER)).get(live))).toEqual(
      sorted([underWay.startAt, ahead.startAt]),
    )
  })

  it.each([
    ['a sweep', () => generateEvents(OWNER)],
    ['a rule edit', () => updateSeriesFor(OWNER, { id: live, startMinutes: 780 })],
  ])('is read once by %s: its fixed rows give the slots and the all-day spans', async (_, run) => {
    const sent = recordSql()
    await run()
    restoreFetch()
    const fixedReads = sent.filter((sql) => /"released".*"events"\."fixed" = /.test(sql))
    expect(fixedReads).toHaveLength(1)
  })

  it('is its kept overrides’ slots: no other master’s, calendar’s or person’s, nor a released one', async () => {
    const slot = dayAt(1)
    await newOverride(ENDED_MASTER, slot)

    await newOverride(ENDED_MASTER, dayAt(2), { releasedAt: RELEASED_AT })
    await newOverride(ENDED_MASTER, dayAt(3), { calendarId: WORK })
    await newOverride('m9', dayAt(4))
    // A slot Google cancelled there: the live copy lists its own.
    await newOverride(ENDED_MASTER, dayAt(8), { kind: 'cancelled' })
    // A released fallback master of the same meeting, and another meeting's series.
    await newLink({ googleEventId: 'f1', kind: 'fallback', releasedAt: RELEASED_AT })
    await newOverride('f1', dayAt(5))
    await endedMaster('m3', await newSeries(), { icalUid: 'other@google.com' })
    await newOverride('m3', dayAt(6))
    // The other member's own ended copy, under the same ids.
    await endedMaster(ENDED_MASTER, await newSeries(STRANGER), { userId: STRANGER })
    await newOverride(ENDED_MASTER, dayAt(7), { userId: STRANGER })

    expect(instants((await importedSkipSlots(OWNER, importedFixedRows(OWNER))).get(live))).toEqual(
      sorted([slot]),
    )
  })
})
