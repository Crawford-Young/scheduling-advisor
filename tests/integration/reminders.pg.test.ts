import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// In-app session reminders (cybond-specs#5, phase A) against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"). Each change
// goes through the app's own core write, then the due read answers from the
// rows it left: only the session (auth()) and next/cache are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { calendarPrefs, events, users } from '@/db/schema'
import { saveDayCheckInFor } from '@/server/core/check-ins'
import { deleteEventFor, updateEventFor } from '@/server/core/events'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { MAX_DUE_REMINDERS, getDueReminders } from '@/server/queries/reminders'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '5a000000-0000-4000-8000-00000000005a'
const OTHER = '5b000000-0000-4000-8000-00000000005b'
const MS_PER_MINUTE = 60_000
const MINUTES_PER_HOUR = 60
const HOURS_PER_DAY = 24
const LEAD = 10
const DURATION_MIN = 45
// Far enough from midnight in the series' zone that "today" holds for the run.
const SAFE_MINUTES = { min: 60, max: 22 * MINUTES_PER_HOUR }
const ZONES = ['UTC', 'Asia/Tokyo', 'America/New_York'] as const

function minutesFromNow(minutes: number): Date {
  return new Date(Date.now() + minutes * MS_PER_MINUTE)
}

async function seedEvent(values: Partial<typeof events.$inferInsert> = {}): Promise<string> {
  const startAt = values.startAt ?? minutesFromNow(5)
  const [row] = await db
    .insert(events)
    .values({
      userId: OWNER,
      title: 'Strength',
      startAt,
      endAt: new Date(startAt.getTime() + DURATION_MIN * MS_PER_MINUTE),
      remindMinutesBefore: LEAD,
      ...values,
    })
    .returning({ id: events.id })
  return row!.id
}

async function dueIds(): Promise<readonly string[]> {
  return (await getDueReminders()).map((r) => r.id)
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  await db.delete(users).where(eq(users.id, OWNER))
  await db.delete(users).where(eq(users.id, OTHER))
  await db.insert(users).values([
    { id: OWNER, email: 'owner@example.test', name: 'Owner' },
    { id: OTHER, email: 'other@example.test', name: 'Other' },
  ])
  await db.insert(calendarPrefs).values([
    { userId: OWNER, remindersEnabled: true },
    { userId: OTHER, remindersEnabled: true },
  ])
})

describe('getDueReminders against Postgres', () => {
  it('shows the owner’s pending event inside its window, with its times', async () => {
    const id = await seedEvent()
    const [due] = await getDueReminders()
    expect(due?.id).toBe(id)
    expect(due?.title).toBe('Strength')
  })

  it('never shows another person’s event', async () => {
    await seedEvent({ userId: OTHER })
    expect(await dueIds()).toEqual([])
  })

  it('shows nothing with Reminders off in Settings', async () => {
    await seedEvent()
    await db
      .update(calendarPrefs)
      .set({ remindersEnabled: false })
      .where(eq(calendarPrefs.userId, OWNER))
    expect(await dueIds()).toEqual([])
  })

  it('shows nothing with no prefs row (Reminders default off)', async () => {
    await seedEvent()
    await db.delete(calendarPrefs).where(eq(calendarPrefs.userId, OWNER))
    expect(await dueIds()).toEqual([])
  })

  it('excludes a lead time of Off, an all-day event, a timeless one and an ended one', async () => {
    await seedEvent({ remindMinutesBefore: null })
    await seedEvent({ allDay: true })
    await seedEvent({ startAt: null, endAt: null })
    await seedEvent({ startAt: minutesFromNow(-90), endAt: minutesFromNow(-1) })
    await seedEvent({ startAt: minutesFromNow(LEAD + 5) })
    expect(await dueIds()).toEqual([])
  })

  it('keeps rows whose window has not opened out of the capped list', async () => {
    // More not-yet-open rows than the cap, all starting before the due one.
    for (let i = 0; i < MAX_DUE_REMINDERS + 1; i += 1) {
      await seedEvent({ startAt: minutesFromNow(20), remindMinutesBefore: 0 })
    }
    const id = await seedEvent({ startAt: minutesFromNow(25), remindMinutesBefore: 30 })
    expect(await dueIds()).toEqual([id])
  })

  it('shows a moved event at its new time, and drops it once moved out of its window', async () => {
    const id = await seedEvent({ startAt: minutesFromNow(3 * MINUTES_PER_HOUR) })
    expect(await dueIds()).toEqual([])

    const soon = minutesFromNow(5)
    const moved = await updateEventFor(OWNER, {
      id,
      startAt: soon.toISOString(),
      endAt: new Date(soon.getTime() + DURATION_MIN * MS_PER_MINUTE).toISOString(),
    })
    expect(moved).not.toHaveProperty('error')
    const [due] = await getDueReminders()
    expect(due).toMatchObject({ id, startAt: soon.toISOString() })

    const later = minutesFromNow(2 * MINUTES_PER_HOUR)
    const movedAway = await updateEventFor(OWNER, {
      id,
      startAt: later.toISOString(),
      endAt: new Date(later.getTime() + DURATION_MIN * MS_PER_MINUTE).toISOString(),
    })
    expect(movedAway).not.toHaveProperty('error')
    expect(await dueIds()).toEqual([])
  })

  it('follows an edited lead time: longer opens it, Off closes it', async () => {
    const id = await seedEvent({ startAt: minutesFromNow(25) })
    expect(await dueIds()).toEqual([])
    expect(await updateEventFor(OWNER, { id, remindMinutesBefore: 30 })).not.toHaveProperty('error')
    expect(await dueIds()).toEqual([id])
    expect(await updateEventFor(OWNER, { id, remindMinutesBefore: null })).not.toHaveProperty(
      'error',
    )
    expect(await dueIds()).toEqual([])
  })

  it('drops a completed event', async () => {
    const id = await seedEvent()
    expect(await dueIds()).toEqual([id])
    expect(await updateEventFor(OWNER, { id, status: 'completed' })).not.toHaveProperty('error')
    expect(await dueIds()).toEqual([])
  })

  it('drops a skipped event (a didnt check-in leaves it pending)', async () => {
    const id = await seedEvent({ startAt: minutesFromNow(-5) })
    expect(await dueIds()).toEqual([id])
    const saved = await saveDayCheckInFor(OWNER, { entries: [{ eventId: id, answer: 'didnt' }] })
    expect(saved).not.toHaveProperty('error')
    const [row] = await db.select({ status: events.status }).from(events).where(eq(events.id, id))
    expect(row?.status).toBe('pending')
    expect(await dueIds()).toEqual([])
  })

  it('drops a deleted event', async () => {
    const id = await seedEvent()
    expect(await dueIds()).toEqual([id])
    expect(await deleteEventFor(OWNER, { id })).not.toHaveProperty('error')
    expect(await dueIds()).toEqual([])
  })

  it('drops an occurrence removed by a series rule edit', async () => {
    const start = minutesFromNow(5)
    const zone = ZONES.find((z) => {
      const minutes = localMinutes(start, z)
      return minutes >= SAFE_MINUTES.min && minutes <= SAFE_MINUTES.max
    })!
    const created = await createSeriesFor(OWNER, {
      title: 'Daily strength',
      freq: 'daily',
      startMinutes: localMinutes(start, zone),
      durationMin: DURATION_MIN,
      timeZone: zone,
      remindMinutesBefore: LEAD,
      anchorStartAt: start,
    })
    if (!('data' in created)) throw new Error(JSON.stringify(created))
    const seriesId = created.data.id
    const [occurrence] = await getDueReminders()
    expect(occurrence?.title).toBe('Daily strength')

    const otherDay = (localWeekday(start, zone) + 3) % 7
    const edited = await updateSeriesFor(OWNER, {
      id: seriesId,
      freq: 'weekly',
      weekdays: [otherDay],
    })
    expect(edited).not.toHaveProperty('error')
    expect(await dueIds()).toEqual([])
  })
})

function localMinutes(at: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(at)
  const hour = Number(parts.find((p) => p.type === 'hour')?.value) % HOURS_PER_DAY
  const minute = Number(parts.find((p) => p.type === 'minute')?.value)
  return hour * MINUTES_PER_HOUR + minute
}

function localWeekday(at: Date, timeZone: string): number {
  const name = new Intl.DateTimeFormat('en-US', { timeZone, weekday: 'short' }).format(at)
  return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(name)
}
