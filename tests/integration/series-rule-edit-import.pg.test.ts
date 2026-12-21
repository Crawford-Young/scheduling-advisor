import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// A rule edit on an IMPORTED series against a real Postgres (#416,
// docs/agents/google-import.md). The edit rebuilds the series' upcoming
// occurrences, and must keep what Google holds: no occurrence on a slot Google
// skips (an EXDATE, a cancelled instance, an override's original slot), and
// the override's own event left in place with its link. Only `next/cache` and
// `server-only` are mocked; the series, the calendar and the links are seeded
// as the sync stores them.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { REMIND_10_MIN_BEFORE, REMIND_30_MIN_BEFORE } from '@/lib/schemas/reminders'
import {
  countKeptFixedOccurrencesFor,
  createSeriesFor,
  deleteSeriesFor,
  updateSeriesFor,
} from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '4c000000-0000-4000-8000-00000000004c'
/** Another person, whose rows no edit of OWNER's may reach. */
const OTHER = '4d000000-0000-4000-8000-00000000004d'
const CAL = 'person@example.com'
const MASTER = 'gym0416'
const MS_PER_MINUTE = 60_000
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE
/**
 * The suite's "now": the clock is pinned here (Date only), so the code under test and the
 * assertions agree on what is upcoming and no case depends on the day it runs.
 */
const REFERENCE_NOW = new Date('2031-06-11T10:00:00.000Z')
const START_MINUTES = 6 * 60
const OLD_DURATION_MIN = 30
/** The edit: a longer session at the same time, so every slot keeps its instant. */
const NEW_DURATION_MIN = 45
/** Upcoming occurrences, counted from the first: days ahead, clear of today. */
const EXDATE_INDEX = 3
const CANCELLED_INDEX = 5
const OVERRIDE_INDEX = 7
/** Google moved the overridden instance two hours later. */
const OVERRIDE_MOVE_MS = 120 * MS_PER_MINUTE
/** An "All in series" move: every occurrence an hour later. */
const SERIES_MOVE_MS = 60 * MS_PER_MINUTE
/** The edit that moves the series onto the override's own time of day. */
const OVERRIDE_START_MINUTES = START_MINUTES + OVERRIDE_MOVE_MS / MS_PER_MINUTE
/** A time of day no rule here generates on, for rows planted beside the series. */
const OFF_SLOT_MS = 13 * 60 * MS_PER_MINUTE

interface Seeded {
  readonly id: string
  readonly exdate: Date
  readonly cancelled: Date
  readonly overrideSlot: Date
  readonly overrideId: string
  readonly overrideStart: Date
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: REFERENCE_NOW })
  await resetDatabase()
  await db.insert(users).values([
    { id: OWNER, email: 'pg-import@example.test', name: 'Owner', username: 'pg_import' },
    { id: OTHER, email: 'pg-other@example.test', name: 'Other', username: 'pg_other' },
  ])
  await db.insert(googleImportCalendars).values({
    userId: OWNER,
    calendarId: CAL,
    summary: 'Person',
    timeZone: 'UTC',
    accessRole: 'owner',
    selected: true,
  })
})

afterAll(() => {
  vi.useRealTimers()
})

async function upcomingOf(seriesId: string) {
  return db
    .select({ id: events.id, startAt: events.startAt, endAt: events.endAt })
    .from(events)
    .where(
      and(
        eq(events.seriesId, seriesId),
        eq(events.status, 'pending'),
        gt(events.startAt, REFERENCE_NOW),
      ),
    )
    .orderBy(asc(events.startAt))
}

/**
 * A daily 06:00 UTC series as a sync leaves an imported one: its master link
 * holds one EXDATE, one instance is cancelled, and one is an override whose
 * event Google moved. No occurrence sits on any of the three original slots.
 * `master` keeps each series' Google ids apart (the link key is per calendar).
 */
async function seedImported(title: string, master: string): Promise<Seeded> {
  const created = await createSeriesFor(OWNER, {
    title,
    freq: 'daily',
    startMinutes: START_MINUTES,
    durationMin: OLD_DURATION_MIN,
    timeZone: 'UTC',
  })
  if (!('data' in created)) throw new Error('the series was not created')
  const id = created.data.id
  const upcoming = await upcomingOf(id)
  const exdate = upcoming[EXDATE_INDEX]!
  const cancelled = upcoming[CANCELLED_INDEX]!
  const override = upcoming[OVERRIDE_INDEX]!
  const overrideSlot = override.startAt!
  const overrideStart = new Date(overrideSlot.getTime() + OVERRIDE_MOVE_MS)

  await db.delete(events).where(eq(events.id, exdate.id))
  await db.delete(events).where(eq(events.id, cancelled.id))
  await db
    .update(events)
    .set({
      title: `${title} (moved)`,
      startAt: overrideStart,
      endAt: new Date(override.endAt!.getTime() + OVERRIDE_MOVE_MS),
    })
    .where(eq(events.id, override.id))
  const link = { userId: OWNER, calendarId: CAL, etag: '"e1"' }
  await db.insert(googleEventLinks).values([
    {
      ...link,
      googleEventId: master,
      kind: 'series',
      seriesId: id,
      exdates: [exdate.startAt!.toISOString()],
    },
    {
      ...link,
      googleEventId: `${master}_cancelled`,
      kind: 'cancelled',
      seriesId: id,
      recurringEventId: master,
      originalStartAt: cancelled.startAt!,
    },
    {
      ...link,
      googleEventId: `${master}_override`,
      kind: 'override',
      eventId: override.id,
      recurringEventId: master,
      originalStartAt: overrideSlot,
    },
  ])
  return {
    id,
    exdate: exdate.startAt!,
    cancelled: cancelled.startAt!,
    overrideSlot,
    overrideId: override.id,
    overrideStart,
  }
}

async function overrideLinkOf(master: string) {
  const [row] = await db
    .select()
    .from(googleEventLinks)
    .where(
      and(
        eq(googleEventLinks.userId, OWNER),
        eq(googleEventLinks.googleEventId, `${master}_override`),
      ),
    )
  return row!
}

function lengthMinutes(row: { startAt: Date | null; endAt: Date | null }): number {
  return (row.endAt!.getTime() - row.startAt!.getTime()) / MS_PER_MINUTE
}

/** A row of the series at an instant no rule generates on, `daysAhead` from today. */
function planted(
  seriesId: string,
  title: string,
  daysAhead: number,
  owner: {
    readonly userId: string
    readonly status: 'pending' | 'completed'
    readonly fixed: boolean
  },
) {
  const midnight = Math.floor(REFERENCE_NOW.getTime() / MS_PER_DAY) * MS_PER_DAY
  const startAt = new Date(midnight + daysAhead * MS_PER_DAY + OFF_SLOT_MS)
  return {
    ...owner,
    seriesId,
    title,
    startAt,
    endAt: new Date(startAt.getTime() + OLD_DURATION_MIN * MS_PER_MINUTE),
  }
}

async function fixedOf(id: string): Promise<boolean> {
  const [row] = await db.select({ fixed: events.fixed }).from(events).where(eq(events.id, id))
  return row!.fixed
}

async function reminderOf(id: string) {
  const [row] = await db
    .select({
      remindMinutesBefore: events.remindMinutesBefore,
      reminderSentAt: events.reminderSentAt,
    })
    .from(events)
    .where(eq(events.id, id))
  return row!
}

describe('a rule edit on an imported series keeps what Google holds (#416)', () => {
  it('leaves every slot Google skips empty, and rebuilds the rest on the new rule', async () => {
    const seeded = await seedImported('Gym, skipped slots', `${MASTER}a`)

    const result = await updateSeriesFor(OWNER, { id: seeded.id, durationMin: NEW_DURATION_MIN })

    expect(result).toHaveProperty('data')
    const after = await upcomingOf(seeded.id)
    const starts = after.map((row) => row.startAt!.getTime())
    expect(starts).not.toContain(seeded.exdate.getTime())
    expect(starts).not.toContain(seeded.cancelled.getTime())
    expect(starts).not.toContain(seeded.overrideSlot.getTime())
    // The edit did rebuild: every other upcoming occurrence has the new length.
    const rebuilt = after.filter((row) => row.id !== seeded.overrideId)
    expect(rebuilt.length).toBeGreaterThan(OVERRIDE_INDEX)
    for (const row of rebuilt) expect(lengthMinutes(row)).toBe(NEW_DURATION_MIN)
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seeded.id))
    expect(series!.durationMin).toBe(NEW_DURATION_MIN)
  })

  it('keeps the override’s event as Google moved it, with its link still active', async () => {
    const master = `${MASTER}b`
    const seeded = await seedImported('Gym, kept override', master)

    const result = await updateSeriesFor(OWNER, { id: seeded.id, durationMin: NEW_DURATION_MIN })

    expect(result).toHaveProperty('data')
    const [kept] = await db.select().from(events).where(eq(events.id, seeded.overrideId))
    expect(kept).toMatchObject({
      seriesId: seeded.id,
      title: 'Gym, kept override (moved)',
      startAt: seeded.overrideStart,
      status: 'pending',
    })
    expect(lengthMinutes(kept!)).toBe(OLD_DURATION_MIN)
    expect(await overrideLinkOf(master)).toMatchObject({
      kind: 'override',
      state: 'active',
      eventId: seeded.overrideId,
      originalStartAt: seeded.overrideSlot,
    })
  })

  it('still rebuilds every upcoming occurrence of a series that was never imported', async () => {
    const created = await createSeriesFor(OWNER, {
      title: 'Run, not imported',
      freq: 'daily',
      startMinutes: START_MINUTES,
      durationMin: OLD_DURATION_MIN,
      timeZone: 'UTC',
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const before = await upcomingOf(created.data.id)

    await updateSeriesFor(OWNER, { id: created.data.id, durationMin: NEW_DURATION_MIN })

    const after = await upcomingOf(created.data.id)
    expect(after.map((row) => row.startAt)).toEqual(before.map((row) => row.startAt))
    for (const row of after) expect(lengthMinutes(row)).toBe(NEW_DURATION_MIN)
    const keptIds = new Set(before.map((row) => row.id))
    expect(after.filter((row) => keptIds.has(row.id))).toEqual([])
  })

  it('frees the kept override when the same save un-fixes the series, and no other row', async () => {
    const master = `${MASTER}c`
    const seeded = await seedImported('Gym, un-fixed', master)
    // Fixing the series fixes its upcoming occurrences, the override's event too.
    await updateSeriesFor(OWNER, { id: seeded.id, fixed: true })
    expect(await fixedOf(seeded.overrideId)).toBe(true)
    // Rows the un-fix must leave fixed: one that has started, one completed,
    // and another person's (the series id alone must never be enough).
    const left = await db
      .insert(events)
      .values([
        planted(seeded.id, 'Started', -1, { userId: OWNER, status: 'pending', fixed: true }),
        planted(seeded.id, 'Done', 2, { userId: OWNER, status: 'completed', fixed: true }),
        planted(seeded.id, 'Not mine', 2, { userId: OTHER, status: 'pending', fixed: true }),
      ])
      .returning({ id: events.id })

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      fixed: false,
      durationMin: NEW_DURATION_MIN,
    })

    expect(result).toHaveProperty('data')
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seeded.id))
    expect(series).toMatchObject({ fixed: false, durationMin: NEW_DURATION_MIN })
    // The override's event is kept as Google moved it, linked, and no longer fixed.
    const [kept] = await db.select().from(events).where(eq(events.id, seeded.overrideId))
    expect(kept).toMatchObject({ startAt: seeded.overrideStart, status: 'pending', fixed: false })
    expect(await overrideLinkOf(master)).toMatchObject({ state: 'active', eventId: kept!.id })
    const stillFixed = await db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.seriesId, seeded.id),
          eq(events.userId, OWNER),
          eq(events.status, 'pending'),
          gt(events.startAt, REFERENCE_NOW),
          eq(events.fixed, true),
        ),
      )
    expect(stillFixed).toEqual([])
    for (const row of left) expect(await fixedOf(row.id)).toBe(true)
  })

  it('fixes the kept override when the same save fixes the series, and no other row', async () => {
    const master = `${MASTER}f`
    const seeded = await seedImported('Gym, fixed', master)
    expect(await fixedOf(seeded.overrideId)).toBe(false)
    // Rows the fix must leave free: one that has started, one completed, and
    // another person's (the series id alone must never be enough).
    const left = await db
      .insert(events)
      .values([
        planted(seeded.id, 'Started', -1, { userId: OWNER, status: 'pending', fixed: false }),
        planted(seeded.id, 'Done', 2, { userId: OWNER, status: 'completed', fixed: false }),
        planted(seeded.id, 'Not mine', 2, { userId: OTHER, status: 'pending', fixed: false }),
      ])
      .returning({ id: events.id })

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      fixed: true,
      durationMin: NEW_DURATION_MIN,
    })

    expect(result).toHaveProperty('data')
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seeded.id))
    expect(series).toMatchObject({ fixed: true, durationMin: NEW_DURATION_MIN })
    // The override's event is kept as Google moved it, linked, and fixed with the series.
    const [kept] = await db.select().from(events).where(eq(events.id, seeded.overrideId))
    expect(kept).toMatchObject({ startAt: seeded.overrideStart, status: 'pending', fixed: true })
    expect(await overrideLinkOf(master)).toMatchObject({ state: 'active', eventId: kept!.id })
    const stillFree = await db
      .select({ id: events.id })
      .from(events)
      .where(
        and(
          eq(events.seriesId, seeded.id),
          eq(events.userId, OWNER),
          eq(events.status, 'pending'),
          gt(events.startAt, REFERENCE_NOW),
          eq(events.fixed, false),
        ),
      )
    expect(stillFree).toEqual([])
    for (const row of left) expect(await fixedOf(row.id)).toBe(false)
    // The DELETE runs before the `fixed` UPDATE: it removed the old free rows,
    // so every upcoming row but the kept override is a rebuilt one with the new
    // length and one row per slot. Were the UPDATE first, it would fix the old
    // rows, the DELETE would spare them and the rebuild would land beside them.
    // (Another person's row, planted above, is not this edit's to rebuild.)
    const upcoming = (await upcomingOf(seeded.id)).filter((row) => row.id !== left[2]!.id)
    const rebuilt = upcoming.filter((row) => row.id !== seeded.overrideId)
    expect(rebuilt.length).toBeGreaterThan(OVERRIDE_INDEX)
    for (const row of rebuilt) expect(lengthMinutes(row)).toBe(NEW_DURATION_MIN)
    const starts = upcoming.map((row) => row.startAt!.getTime())
    expect(new Set(starts).size).toBe(starts.length)
  })

  it('puts no new occurrence on the instant of the override it keeps', async () => {
    const seeded = await seedImported('Gym, moved onto the override', `${MASTER}d`)

    // 06:00 to 08:00: the new rule's slot on the override's day is the
    // override's own instant.
    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      startMinutes: OVERRIDE_START_MINUTES,
    })

    expect(result).toHaveProperty('data')
    const after = await upcomingOf(seeded.id)
    const atOverride = after.filter(
      (row) => row.startAt!.getTime() === seeded.overrideStart.getTime(),
    )
    expect(atOverride.map((row) => row.id)).toEqual([seeded.overrideId])
    // The edit did move the series: the days around the override hold the new time.
    const starts = after.map((row) => row.startAt!.getTime())
    expect(starts).toContain(seeded.overrideStart.getTime() - MS_PER_DAY)
    expect(starts).toContain(seeded.overrideStart.getTime() + MS_PER_DAY)
    expect(new Set(starts).size).toBe(starts.length)
  })

  // The DELETE keeps the override's event and an occurrence fixed on its own
  // (#285): the same save's new lead time reaches them too, re-armed (#480).
  it('gives the rows it keeps a new reminder from the same save, and no other row', async () => {
    const seeded = await seedImported('Gym, reminded', `${MASTER}g`)
    const sentAt = new Date(REFERENCE_NOW.getTime() - MS_PER_DAY)
    await db.update(events).set({ reminderSentAt: sentAt }).where(eq(events.id, seeded.overrideId))
    const [ownFixed] = await db
      .insert(events)
      .values(
        planted(seeded.id, 'Fixed itself', 2, { userId: OWNER, status: 'pending', fixed: true }),
      )
      .returning({ id: events.id })
    // Rows the edit must leave unreminded: one that has started, one completed,
    // and another person's (the series id alone must never be enough).
    const left = await db
      .insert(events)
      .values([
        planted(seeded.id, 'Started', -1, { userId: OWNER, status: 'pending', fixed: false }),
        planted(seeded.id, 'Done', 2, { userId: OWNER, status: 'completed', fixed: false }),
        planted(seeded.id, 'Not mine', 2, { userId: OTHER, status: 'pending', fixed: false }),
      ])
      .returning({ id: events.id })

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      durationMin: NEW_DURATION_MIN,
      remindMinutesBefore: REMIND_10_MIN_BEFORE,
    })

    expect(result).toHaveProperty('data')
    expect(await reminderOf(seeded.overrideId)).toEqual({
      remindMinutesBefore: REMIND_10_MIN_BEFORE,
      reminderSentAt: null,
    })
    expect(await reminderOf(ownFixed!.id)).toMatchObject({
      remindMinutesBefore: REMIND_10_MIN_BEFORE,
    })
    const upcoming = await upcomingOf(seeded.id)
    for (const row of upcoming) {
      if (row.id === left[2]!.id) continue
      expect(await reminderOf(row.id)).toMatchObject({ remindMinutesBefore: REMIND_10_MIN_BEFORE })
    }
    for (const row of left) {
      expect(await reminderOf(row.id)).toMatchObject({ remindMinutesBefore: null })
    }
  })

  it('keeps the stamp of a kept row already on the new lead time (#490)', async () => {
    const seeded = await seedImported('Gym, same lead', `${MASTER}i`)
    const sentAt = new Date(REFERENCE_NOW.getTime() - MS_PER_DAY)
    const [ownFixed] = await db
      .insert(events)
      .values({
        ...planted(seeded.id, 'Fixed itself', 2, {
          userId: OWNER,
          status: 'pending',
          fixed: true,
        }),
        remindMinutesBefore: REMIND_10_MIN_BEFORE,
        reminderSentAt: sentAt,
      })
      .returning({ id: events.id })
    await db.update(events).set({ reminderSentAt: sentAt }).where(eq(events.id, seeded.overrideId))

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      durationMin: NEW_DURATION_MIN,
      remindMinutesBefore: REMIND_10_MIN_BEFORE,
    })

    expect(result).toHaveProperty('data')
    expect(await reminderOf(ownFixed!.id)).toEqual({
      remindMinutesBefore: REMIND_10_MIN_BEFORE,
      reminderSentAt: sentAt,
    })
    // The override's event was on another lead time, so it is re-armed.
    expect(await reminderOf(seeded.overrideId)).toEqual({
      remindMinutesBefore: REMIND_10_MIN_BEFORE,
      reminderSentAt: null,
    })
  })

  it('re-arms only the rows whose lead time changes on a reminder-only save (#490)', async () => {
    const seeded = await seedImported('Gym, reminder only', `${MASTER}j`)
    const sentAt = new Date(REFERENCE_NOW.getTime() - MS_PER_DAY)
    const base = { userId: OWNER, status: 'pending', fixed: false } as const
    const rows = await db
      .insert(events)
      .values([
        {
          ...planted(seeded.id, 'Already 10', 2, base),
          remindMinutesBefore: REMIND_10_MIN_BEFORE,
          reminderSentAt: sentAt,
        },
        {
          ...planted(seeded.id, 'Was 30', 3, base),
          remindMinutesBefore: REMIND_30_MIN_BEFORE,
          reminderSentAt: sentAt,
        },
        { ...planted(seeded.id, 'Was off', 4, base), reminderSentAt: sentAt },
      ])
      .returning({ id: events.id })

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      remindMinutesBefore: REMIND_10_MIN_BEFORE,
    })

    expect(result).toHaveProperty('data')
    expect(await reminderOf(rows[0]!.id)).toEqual({
      remindMinutesBefore: REMIND_10_MIN_BEFORE,
      reminderSentAt: sentAt,
    })
    expect(await reminderOf(rows[1]!.id)).toEqual({
      remindMinutesBefore: REMIND_10_MIN_BEFORE,
      reminderSentAt: null,
    })
    expect(await reminderOf(rows[2]!.id)).toEqual({
      remindMinutesBefore: REMIND_10_MIN_BEFORE,
      reminderSentAt: null,
    })
  })

  // #508: the scoped re-arm CASE with a null bound parameter.
  it('re-arms only the rows not already off on a reminder-only save that turns it off', async () => {
    const seeded = await seedImported('Gym, reminder only off', `${MASTER}o`)
    const sentAt = new Date(REFERENCE_NOW.getTime() - MS_PER_DAY)
    const base = { userId: OWNER, status: 'pending', fixed: false } as const
    await updateSeriesFor(OWNER, { id: seeded.id, remindMinutesBefore: REMIND_30_MIN_BEFORE })
    const rows = await db
      .insert(events)
      .values([
        { ...planted(seeded.id, 'Already off', 2, base), reminderSentAt: sentAt },
        {
          ...planted(seeded.id, 'Was 30', 3, base),
          remindMinutesBefore: REMIND_30_MIN_BEFORE,
          reminderSentAt: sentAt,
        },
      ])
      .returning({ id: events.id })

    const result = await updateSeriesFor(OWNER, { id: seeded.id, remindMinutesBefore: null })

    expect(result).toHaveProperty('data')
    expect(await reminderOf(rows[0]!.id)).toEqual({
      remindMinutesBefore: null,
      reminderSentAt: sentAt,
    })
    expect(await reminderOf(rows[1]!.id)).toEqual({
      remindMinutesBefore: null,
      reminderSentAt: null,
    })
  })

  it('turns the kept rows’ reminder off when the same save turns it off, and no other row', async () => {
    const seeded = await seedImported('Gym, reminder off', `${MASTER}h`)
    // A reminder-only save reaches every upcoming occurrence, the override's event too.
    await updateSeriesFor(OWNER, { id: seeded.id, remindMinutesBefore: REMIND_30_MIN_BEFORE })
    expect(await reminderOf(seeded.overrideId)).toMatchObject({
      remindMinutesBefore: REMIND_30_MIN_BEFORE,
    })
    const left = await db
      .insert(events)
      .values(
        [
          planted(seeded.id, 'Started', -1, { userId: OWNER, status: 'pending', fixed: false }),
          planted(seeded.id, 'Done', 2, { userId: OWNER, status: 'completed', fixed: false }),
          planted(seeded.id, 'Not mine', 2, { userId: OTHER, status: 'pending', fixed: false }),
        ].map((row) => ({ ...row, remindMinutesBefore: REMIND_30_MIN_BEFORE })),
      )
      .returning({ id: events.id })

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      durationMin: NEW_DURATION_MIN,
      remindMinutesBefore: null,
    })

    expect(result).toHaveProperty('data')
    expect(await reminderOf(seeded.overrideId)).toMatchObject({ remindMinutesBefore: null })
    for (const row of left) {
      expect(await reminderOf(row.id)).toMatchObject({ remindMinutesBefore: REMIND_30_MIN_BEFORE })
    }
  })

  it('does the same when the save also un-fixes the series: one free row on that instant', async () => {
    const seeded = await seedImported('Gym, un-fixed onto the override', `${MASTER}e`)
    await updateSeriesFor(OWNER, { id: seeded.id, fixed: true })

    const result = await updateSeriesFor(OWNER, {
      id: seeded.id,
      fixed: false,
      startMinutes: OVERRIDE_START_MINUTES,
    })

    expect(result).toHaveProperty('data')
    const after = await upcomingOf(seeded.id)
    const atOverride = after.filter(
      (row) => row.startAt!.getTime() === seeded.overrideStart.getTime(),
    )
    expect(atOverride.map((row) => row.id)).toEqual([seeded.overrideId])
    expect(await fixedOf(seeded.overrideId)).toBe(false)
  })
})

// #509: an "All in series" lead-time edit (`updateSeriesOccurrencesFor`) re-arms
// only the targets whose lead time changes, as a series' reminder-only save
// does (#490); a moved start still re-arms every target.
describe('an "All in series" lead-time edit (#509)', () => {
  async function seedReminded(title: string) {
    const created = await createSeriesFor(OWNER, {
      title,
      freq: 'daily',
      startMinutes: START_MINUTES,
      durationMin: OLD_DURATION_MIN,
      timeZone: 'UTC',
    })
    if (!('data' in created)) throw new Error('the series was not created')
    const [first, second, third] = await upcomingOf(created.data.id)
    const sentAt = new Date(REFERENCE_NOW.getTime() - MS_PER_DAY)
    await db
      .update(events)
      .set({ remindMinutesBefore: REMIND_10_MIN_BEFORE, reminderSentAt: sentAt })
      .where(eq(events.id, first!.id))
    await db
      .update(events)
      .set({ remindMinutesBefore: REMIND_30_MIN_BEFORE, reminderSentAt: sentAt })
      .where(eq(events.id, second!.id))
    await db.update(events).set({ reminderSentAt: sentAt }).where(eq(events.id, third!.id))
    return { ids: [first!.id, second!.id, third!.id] as const, sentAt }
  }

  it('keeps the stamp of a target already on the new lead time', async () => {
    const { ids, sentAt } = await seedReminded('Gym, all in series 10')

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: ids[1],
      fields: { remindMinutesBefore: REMIND_10_MIN_BEFORE },
    })

    expect(result).toHaveProperty('data')
    const on10 = { remindMinutesBefore: REMIND_10_MIN_BEFORE }
    expect(await reminderOf(ids[0])).toEqual({ ...on10, reminderSentAt: sentAt })
    expect(await reminderOf(ids[1])).toEqual({ ...on10, reminderSentAt: null })
    expect(await reminderOf(ids[2])).toEqual({ ...on10, reminderSentAt: null })
  })

  it('keeps the stamp of a target already off when the edit turns it off', async () => {
    const { ids, sentAt } = await seedReminded('Gym, all in series off')

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: ids[0],
      fields: { remindMinutesBefore: null },
    })

    expect(result).toHaveProperty('data')
    expect(await reminderOf(ids[0])).toEqual({ remindMinutesBefore: null, reminderSentAt: null })
    expect(await reminderOf(ids[1])).toEqual({ remindMinutesBefore: null, reminderSentAt: null })
    expect(await reminderOf(ids[2])).toEqual({ remindMinutesBefore: null, reminderSentAt: sentAt })
  })

  it('re-arms every target when the same edit moves the start', async () => {
    const { ids } = await seedReminded('Gym, all in series moved')
    const [edited] = await db
      .select({ startAt: events.startAt, endAt: events.endAt })
      .from(events)
      .where(eq(events.id, ids[0]))

    const result = await updateSeriesOccurrencesFor(OWNER, {
      eventId: ids[0],
      startAt: new Date(edited!.startAt!.getTime() + SERIES_MOVE_MS).toISOString(),
      endAt: new Date(edited!.endAt!.getTime() + SERIES_MOVE_MS).toISOString(),
      fields: { remindMinutesBefore: REMIND_10_MIN_BEFORE },
    })

    expect(result).toHaveProperty('data')
    for (const id of ids) {
      expect(await reminderOf(id)).toEqual({
        remindMinutesBefore: REMIND_10_MIN_BEFORE,
        reminderSentAt: null,
      })
    }
  })
})

describe('the kept count of an imported series (#481)', () => {
  it('counts the linked rows a rule edit keeps with the fixed ones, each row once', async () => {
    const seeded = await seedImported('Gym, kept count', `${MASTER}k`)
    // A linked row that is also fixed on its own must count once, not twice.
    await db.update(events).set({ fixed: true }).where(eq(events.id, seeded.overrideId))
    const [ownFixed] = await db
      .insert(events)
      .values(
        planted(seeded.id, 'Fixed itself', 2, { userId: OWNER, status: 'pending', fixed: true }),
      )
      .returning({ id: events.id })
    const [, , notMine] = await db
      .insert(events)
      .values([
        planted(seeded.id, 'Free', 3, { userId: OWNER, status: 'pending', fixed: false }),
        planted(seeded.id, 'Done', 2, { userId: OWNER, status: 'completed', fixed: true }),
        planted(seeded.id, 'Not mine', 2, { userId: OTHER, status: 'pending', fixed: true }),
      ])
      .returning({ id: events.id })

    // The override (linked and fixed) and the fixed one: two rows kept.
    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'edit' })).toEqual({
      data: { count: 2 },
    })
    // It is the number the edit then leaves: those two upcoming rows stay.
    await updateSeriesFor(OWNER, { id: seeded.id, durationMin: NEW_DURATION_MIN })
    const kept = (await upcomingOf(seeded.id)).filter(
      (row) => lengthMinutes(row) === OLD_DURATION_MIN,
    )
    // Exactly those two of the owner's, plus another person's row the edit never touches.
    expect(kept.map((row) => row.id).sort()).toEqual(
      [seeded.overrideId, ownFixed!.id, notMine!.id].sort(),
    )
  })

  it('counts an un-fixed linked row, and only the linked ones when the series is fixed', async () => {
    const seeded = await seedImported('Gym, kept count, linked only', `${MASTER}l`)
    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'edit' })).toEqual({
      data: { count: 1 },
    })

    await updateSeriesFor(OWNER, { id: seeded.id, fixed: true })

    // Every occurrence is fixed now, and the edit removes all but the linked one.
    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'edit' })).toEqual({
      data: { count: 1 },
    })
  })

  it('counts a linked unfixed row in the edit kind and not in the delete kind', async () => {
    const seeded = await seedImported('Gym, kept count, delete kind', `${MASTER}m`)
    const [ownFixed] = await db
      .insert(events)
      .values(
        planted(seeded.id, 'Fixed itself', 2, { userId: OWNER, status: 'pending', fixed: true }),
      )
      .returning({ id: events.id })
    expect(ownFixed).toBeDefined()

    // deleteFuture spares only what is fixed on its own; the linked row goes.
    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'delete' })).toEqual({
      data: { count: 1 },
    })
    // A rule edit also spares the linked override.
    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'edit' })).toEqual({
      data: { count: 2 },
    })
    await deleteSeriesFor(OWNER, { id: seeded.id, mode: 'deleteFuture' })
    const [gone] = await db.select().from(events).where(eq(events.id, seeded.overrideId))
    expect(gone).toBeUndefined()
    const [stays] = await db.select().from(events).where(eq(events.id, ownFixed!.id))
    expect(stays).toBeDefined()
  })

  it('counts a linked unfixed row 1 in the edit kind and 0 in the delete kind', async () => {
    const seeded = await seedImported('Gym, kept count, linked only, kinds', `${MASTER}n`)
    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'edit' })).toEqual({
      data: { count: 1 },
    })
    expect(await countKeptFixedOccurrencesFor(OWNER, { id: seeded.id, kind: 'delete' })).toEqual({
      data: { count: 0 },
    })
  })
})
