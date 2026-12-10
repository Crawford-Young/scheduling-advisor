import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// `importedTargets` against a real Postgres (scheduling-advisor#444, #450,
// #452, docs/agents/google-import.md, "The overwrite note"): the read behind
// the "a Google change replaces this" note. Its joins decide who is named and
// which events count, so the rows are planted here and the sets read back:
// the owner's rows only, through active links only, pending upcoming events
// only, and never an override or an instance the sync has stopped writing.

vi.mock('server-only', () => ({}))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { importedTargets } from '@/server/google-import/links'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '8b000000-0000-4000-8000-00000000008b'
const STRANGER = '8c000000-0000-4000-8000-00000000008c'
// The same calendar id for both people, as two members of one shared calendar have.
const CAL = 'shared@example.test'
const WORK = 'work@example.test'
const NOW = new Date('2027-01-05T12:00:00Z')
const PAST = new Date('2027-01-01T09:00:00Z')
const SOON = new Date('2027-01-08T09:00:00Z')
const HOUR_MS = 3_600_000
const START_MINUTES = 540
const DURATION_MIN = 60
const MASTER = 'm1'
const FALLBACK = 'f1'

type NewLink = typeof googleEventLinks.$inferInsert
type NewEvent = Partial<typeof events.$inferInsert>

async function newEvent(fields: NewEvent = {}, userId = OWNER): Promise<string> {
  const startAt = fields.startAt ?? SOON
  const [row] = await db
    .insert(events)
    .values({
      userId,
      title: 'Imported',
      startAt,
      endAt: new Date(startAt.getTime() + HOUR_MS),
      ...fields,
    })
    .returning({ id: events.id })
  return row!.id
}

async function newSeries(fixed = false, userId = OWNER): Promise<string> {
  const [row] = await db
    .insert(eventSeries)
    .values({
      userId,
      title: 'Standup',
      freq: 'weekly',
      weekdays: [1],
      startMinutes: START_MINUTES,
      durationMin: DURATION_MIN,
      timeZone: 'UTC',
      startsAt: PAST,
      fixed,
    })
    .returning({ id: eventSeries.id })
  return row!.id
}

type LinkFields = Omit<NewLink, 'userId' | 'calendarId' | 'etag'>

async function link(fields: LinkFields, userId = OWNER, calendarId = CAL): Promise<void> {
  await db.insert(googleEventLinks).values({ userId, calendarId, etag: '"1"', ...fields })
}

/** A child link (an override or a fallback master's instance) of `masterId`. */
function child(
  kind: 'override' | 'instance',
  googleEventId: string,
  eventId: string,
  masterId: string,
  state: 'active' | 'detached' = 'active',
): LinkFields {
  return { googleEventId, kind, state, eventId, recurringEventId: masterId, originalStartAt: SOON }
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  await db.delete(users)
  await db.insert(users).values([
    { id: OWNER, email: 'owner@example.test' },
    { id: STRANGER, email: 'stranger@example.test' },
  ])
  await db.insert(googleImportCalendars).values([
    { userId: OWNER, calendarId: CAL, summary: 'Shared', accessRole: 'owner', selected: true },
    { userId: OWNER, calendarId: WORK, summary: 'Work', accessRole: 'owner', selected: true },
    { userId: STRANGER, calendarId: CAL, summary: 'Shared', accessRole: 'owner', selected: true },
  ])
})

describe('importedTargets: owner-only', () => {
  it('names only the rows of the person asked for', async () => {
    const mine = await newEvent()
    const mySeries = await newSeries()
    const theirs = await newEvent({}, STRANGER)
    const theirSeries = await newSeries(false, STRANGER)
    await link({ googleEventId: 'one-off', kind: 'event', eventId: mine })
    await link({ googleEventId: MASTER, kind: 'series', seriesId: mySeries })
    await link({ googleEventId: 'one-off', kind: 'event', eventId: theirs }, STRANGER)
    await link({ googleEventId: MASTER, kind: 'series', seriesId: theirSeries }, STRANGER)

    expect(await importedTargets(OWNER, NOW)).toEqual({
      eventIds: new Set([mine]),
      keptEventIds: new Set(),
      seriesIds: new Set([mySeries]),
      unfixedSeriesIds: new Set([mySeries]),
    })
    expect(await importedTargets(STRANGER, NOW)).toEqual({
      eventIds: new Set([theirs]),
      keptEventIds: new Set(),
      seriesIds: new Set([theirSeries]),
      unfixedSeriesIds: new Set([theirSeries]),
    })
  })

  it("never surfaces another person's row through the owner's own link", async () => {
    // No constraint ties a link's target to its owner (the code does), so the
    // join on `user_id` is the only thing between this link and their rows.
    const theirs = await newEvent({}, STRANGER)
    const theirSeries = await newSeries(false, STRANGER)
    await link({ googleEventId: 'crossed', kind: 'event', eventId: theirs })
    await link({ googleEventId: MASTER, kind: 'series', seriesId: theirSeries })

    expect(await importedTargets(OWNER, NOW)).toEqual({
      eventIds: new Set(),
      keptEventIds: new Set(),
      seriesIds: new Set(),
      unfixedSeriesIds: new Set(),
    })
  })

  it("never takes another person's master link for the owner's override", async () => {
    // Same calendar id, same Google id: only `user_id` tells the masters apart.
    const series = await newSeries()
    const override = await newEvent({ seriesId: series })
    const theirSeries = await newSeries(false, STRANGER)
    await link({ googleEventId: MASTER, kind: 'series', state: 'detached', seriesId: series })
    await link(child('override', `${MASTER}_1`, override, MASTER))
    await link({ googleEventId: MASTER, kind: 'series', seriesId: theirSeries }, STRANGER)

    const targets = await importedTargets(OWNER, NOW)
    expect(targets.eventIds).toEqual(new Set())
    expect(targets.keptEventIds).toEqual(new Set([override]))
  })

  it("never takes the owner's master link in another calendar for an override", async () => {
    const series = await newSeries()
    const override = await newEvent({ seriesId: series })
    await link({ googleEventId: MASTER, kind: 'series', seriesId: series }, OWNER, WORK)
    await link(child('override', `${MASTER}_1`, override, MASTER))

    const targets = await importedTargets(OWNER, NOW)
    expect(targets.eventIds).toEqual(new Set())
    expect(targets.keptEventIds).toEqual(new Set([override]))
  })
})

describe('importedTargets: active links only', () => {
  it('follows an event through an active link, and keeps one whose link is detached', async () => {
    const followed = await newEvent()
    const detached = await newEvent()
    await link({ googleEventId: 'followed', kind: 'event', eventId: followed })
    await link({ googleEventId: 'detached', kind: 'event', state: 'detached', eventId: detached })
    await link({ googleEventId: 'matched', kind: 'event', state: 'suppressed' })

    const targets = await importedTargets(OWNER, NOW)
    expect(targets.eventIds).toEqual(new Set([followed]))
    expect(targets.keptEventIds).toEqual(new Set([detached]))
  })

  it('counts a series through its active master link only, fixed or not', async () => {
    const open = await newSeries()
    const fixed = await newSeries(true)
    const detached = await newSeries()
    const cancelledOnly = await newSeries()
    await link({ googleEventId: 'open', kind: 'series', seriesId: open })
    await link({ googleEventId: 'fixed', kind: 'series', seriesId: fixed })
    await link({ googleEventId: 'gone', kind: 'series', state: 'detached', seriesId: detached })
    // A cancelled slot points at its series too, and is never a master.
    await link({
      googleEventId: 'gone_1',
      kind: 'cancelled',
      seriesId: cancelledOnly,
      recurringEventId: 'gone',
      originalStartAt: SOON,
    })

    const targets = await importedTargets(OWNER, NOW)
    expect(targets.seriesIds).toEqual(new Set([open, fixed]))
    expect(targets.unfixedSeriesIds).toEqual(new Set([open]))
    expect(targets.eventIds).toEqual(new Set())
    expect(targets.keptEventIds).toEqual(new Set())
  })
})

describe('importedTargets: pending upcoming events only (#452)', () => {
  it('leaves out a linked event that is past, completed, untimed or starting exactly at now', async () => {
    const upcoming = await newEvent({ startAt: new Date(NOW.getTime() + 1) })
    const past = await newEvent({ startAt: PAST })
    const atNow = await newEvent({ startAt: NOW })
    const completed = await newEvent({ status: 'completed' })
    const untimed = await newEvent()
    await db.update(events).set({ startAt: null, endAt: null }).where(eq(events.id, untimed))
    const pastDetached = await newEvent({ startAt: PAST })
    await link({ googleEventId: 'upcoming', kind: 'event', eventId: upcoming })
    await link({ googleEventId: 'past', kind: 'event', eventId: past })
    await link({ googleEventId: 'at-now', kind: 'event', eventId: atNow })
    await link({ googleEventId: 'completed', kind: 'event', eventId: completed })
    await link({ googleEventId: 'untimed', kind: 'event', eventId: untimed })
    await link({ googleEventId: 'old', kind: 'event', state: 'detached', eventId: pastDetached })

    const targets = await importedTargets(OWNER, NOW)
    expect(targets.eventIds).toEqual(new Set([upcoming]))
    expect(targets.keptEventIds).toEqual(new Set())
  })

  it('reads the instant it is given, not the clock', async () => {
    const event = await newEvent()
    await link({ googleEventId: 'one-off', kind: 'event', eventId: event })

    expect((await importedTargets(OWNER, new Date(SOON.getTime() - 1))).eventIds).toEqual(
      new Set([event]),
    )
    expect((await importedTargets(OWNER, SOON)).eventIds).toEqual(new Set())
  })
})

describe('importedTargets: an override or an instance the sync no longer writes (#450)', () => {
  it('follows an override whose own link and master link are both active', async () => {
    const series = await newSeries()
    const override = await newEvent({ seriesId: series })
    await link({ googleEventId: MASTER, kind: 'series', seriesId: series })
    await link(child('override', `${MASTER}_1`, override, MASTER))

    const targets = await importedTargets(OWNER, NOW)
    expect(targets.eventIds).toEqual(new Set([override]))
    expect(targets.keptEventIds).toEqual(new Set())
    expect(targets.unfixedSeriesIds).toEqual(new Set([series]))
  })

  it('keeps an override whose own link is detached, though its series is still imported', async () => {
    const series = await newSeries()
    const override = await newEvent({ seriesId: series })
    await link({ googleEventId: MASTER, kind: 'series', seriesId: series })
    await link(child('override', `${MASTER}_1`, override, MASTER, 'detached'))

    const targets = await importedTargets(OWNER, NOW)
    expect(targets.eventIds).toEqual(new Set())
    expect(targets.keptEventIds).toEqual(new Set([override]))
    expect(targets.unfixedSeriesIds).toEqual(new Set([series]))
  })

  it('keeps an override whose master link is detached, suppressed or missing', async () => {
    const detachedSeries = await newSeries(true)
    const underDetached = await newEvent({ seriesId: detachedSeries })
    const underSuppressed = await newEvent()
    const orphan = await newEvent()
    await link({
      googleEventId: 'detached-master',
      kind: 'series',
      state: 'detached',
      seriesId: detachedSeries,
    })
    await link({ googleEventId: 'suppressed-master', kind: 'series', state: 'suppressed' })
    await link(child('override', 'detached-master_1', underDetached, 'detached-master'))
    await link(child('override', 'suppressed-master_1', underSuppressed, 'suppressed-master'))
    await link(child('override', 'no-master_1', orphan, 'no-master'))

    const targets = await importedTargets(OWNER, NOW)
    expect(targets.eventIds).toEqual(new Set())
    expect(targets.keptEventIds).toEqual(new Set([underDetached, underSuppressed, orphan]))
    expect(targets.seriesIds).toEqual(new Set())
  })

  it('keeps an override whose series the person deleted: its master link has no target', async () => {
    const series = await newSeries()
    const override = await newEvent({ seriesId: series })
    await link({ googleEventId: MASTER, kind: 'series', seriesId: series })
    await link(child('override', `${MASTER}_1`, override, MASTER))
    // The delete sets the master link's `series_id` to null and leaves it `active`.
    await db.delete(eventSeries).where(eq(eventSeries.id, series))

    const targets = await importedTargets(OWNER, NOW)
    expect(targets.eventIds).toEqual(new Set())
    expect(targets.keptEventIds).toEqual(new Set([override]))
    expect(targets.seriesIds).toEqual(new Set())
  })

  it("follows a fallback master's instance while the master is active, and keeps it after", async () => {
    const live = await newEvent()
    const retired = await newEvent()
    await link({ googleEventId: FALLBACK, kind: 'fallback' })
    await link({ googleEventId: 'f2', kind: 'fallback', state: 'detached' })
    await link(child('instance', `${FALLBACK}_1`, live, FALLBACK))
    await link(child('instance', 'f2_1', retired, 'f2'))

    const targets = await importedTargets(OWNER, NOW)
    expect(targets.eventIds).toEqual(new Set([live]))
    expect(targets.keptEventIds).toEqual(new Set([retired]))
  })
})
