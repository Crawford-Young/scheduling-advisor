import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Seeded runs of saves over the times of a series, against a real Postgres
// (cybond-specs#58, docs/agents/series-and-habits.md, "Pairing"): what must hold
// after each, whatever the order. Every run is told by its seed, so a failing one
// repeats. The runs of a series with one time a day are held to a stored snapshot.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { calendarPrefs, checkIns, events, eventSeries, pushSubscriptions, users } from '@/db/schema'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { claimDueReminders } from '@/server/cron/reminder-claims'
import { resetDatabase } from '../e2e/support/database'

const OWNER = '58200000-0000-4000-8000-000000000058'
const MONDAY = 1
const WEDNESDAY = 3
const HOUR = 60
const LENGTH = 30
const LEAD = 60
const MINUTE_MS = 60_000
const MON = '2027-03-01'
const WED = '2027-03-03'
/** Before the week, just as the first reminder is sent, and with the first time begun. */
const CLOCKS = ['2027-02-28T12:00:00Z', `${MON}T08:30:00Z`, `${MON}T12:00:00Z`]
const STARTS = [9, 10, 15, 18, 19, 21].map((hour) => hour * HOUR)
const RUNS = 120
const ONE_TIME_RUNS = 60
const DRAGGED_RUNS = 60
const SAVES = 3
const SEED_STEP = 0x6d2b79f5
const UINT32 = 2 ** 32

type Row = typeof events.$inferSelect

interface Slot {
  readonly slot: number
  readonly startMinutes: number
  readonly durationMin: number
  readonly title?: string
  readonly weekdays?: number[]
}

interface Times {
  readonly startMinutes: number
  readonly slots: Slot[]
}

interface Dice {
  readonly below: (limit: number) => number
  readonly pick: <T>(items: readonly T[]) => T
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

function at(day: string, minutes: number): Date {
  return new Date(Date.parse(`${day}T00:00:00Z`) + minutes * MINUTE_MS)
}

function dayOf({ startAt }: Pick<Row, 'startAt'>): string {
  return startAt!.toISOString().slice(0, MON.length)
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(CLOCKS[0]!) })
})

afterEach(() => {
  vi.useRealTimers()
})

async function freshOwner(): Promise<void> {
  vi.setSystemTime(new Date(CLOCKS[0]!))
  await db.delete(users)
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-582@example.test', name: 'Owner', timezone: 'UTC' })
  await db.insert(calendarPrefs).values({ userId: OWNER, remindersEnabled: true })
  await db
    .insert(pushSubscriptions)
    .values({ userId: OWNER, endpoint: 'https://push.test/582', p256dh: 'p', auth: 'a' })
}

async function created(slots: Slot[]): Promise<string> {
  await freshOwner()
  const result = await createSeriesFor(OWNER, {
    title: 'Morning',
    freq: 'weekly',
    weekdays: [MONDAY, WEDNESDAY],
    startMinutes: STARTS[0]!,
    durationMin: LENGTH,
    timeZone: 'UTC',
    remindMinutesBefore: LEAD,
    visibility: 'friends',
    slots,
  })
  if (!('data' in result)) throw new Error('the series was not created')
  return result.data.id
}

/** The series' rows of its first Monday and Wednesday. */
async function weekRows(id: string): Promise<Row[]> {
  const rows = await db
    .select()
    .from(events)
    .where(eq(events.seriesId, id))
    .orderBy(asc(events.startAt), asc(events.seriesSlot))
  return rows.filter((row) => [MON, WED].includes(dayOf(row)))
}

async function storedTimes(id: string): Promise<Times> {
  const [row] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  return { startMinutes: row!.startMinutes, slots: row!.slots as Slot[] }
}

/**
 * A next set of times: two swap, one is narrowed to a weekday, added, removed or
 * moved, or the first takes its start as it moves on. A new start is often one of `old`, where a session still stands.
 */
function edited({ startMinutes, slots }: Times, old: number[], { below, pick }: Dice): Times {
  const taken = [startMinutes, ...slots.map((slot) => slot.startMinutes)]
  const reused = old.filter((start) => !taken.includes(start))
  const unused = STARTS.filter((start) => !taken.includes(start))
  const free = pick(reused.length > 0 && below(2) === 0 ? reused : unused)
  const index = below(slots.length)
  const chosen = slots[index]
  const others = slots.filter((slot) => slot !== chosen)
  // Two times of one title are two sessions, so what one shares says nothing of the other.
  const title = ['Evening', 'Late', 'Night'].find((name) =>
    slots.every((slot) => slot.title !== name),
  )
  const added = { slot: 90, startMinutes: free, durationMin: LENGTH, title }
  if (chosen === undefined) return { startMinutes, slots: [added] }
  const kind = pick([
    'swap',
    'narrow',
    'add',
    'remove',
    'move',
    'move first',
    'replace first',
    'move up',
  ])
  switch (kind) {
    case 'swap':
      return {
        startMinutes: chosen.startMinutes,
        slots: slots.map((slot) => (slot === chosen ? { ...slot, startMinutes } : slot)),
      }
    case 'narrow':
      return {
        startMinutes,
        slots: slots.map((slot) =>
          slot === chosen ? { ...slot, weekdays: [pick([MONDAY, WEDNESDAY])] } : slot,
        ),
      }
    case 'add':
      return slots.length > 2
        ? { startMinutes, slots: others }
        : { startMinutes, slots: [...slots, added] }
    case 'remove':
      return { startMinutes, slots: others }
    case 'move':
      return {
        startMinutes,
        slots: slots.map((slot) => (slot === chosen ? { ...slot, startMinutes: free } : slot)),
      }
    case 'move first':
      return { startMinutes: free, slots }
    case 'move up':
      return {
        startMinutes: chosen.startMinutes,
        slots: slots.map((slot) => (slot === chosen ? { ...slot, startMinutes: free } : slot)),
      }
    default:
      return { startMinutes: chosen.startMinutes, slots: others }
  }
}

/** What each day plans: a slot number by start. */
function plannedOn(day: string, { startMinutes, slots }: Times): Map<number, number> {
  const weekday = day === MON ? MONDAY : WEDNESDAY
  const extra = slots.filter(({ weekdays }) => weekdays?.includes(weekday) ?? true)
  return new Map([
    [+at(day, startMinutes), 0],
    ...extra.map((slot) => [+at(day, slot.startMinutes), slot.slot] as const),
  ])
}

function minutesOf({ startAt }: Row): number {
  return startAt!.getUTCHours() * HOUR + startAt!.getUTCMinutes()
}

/** A session a save cannot remove: Fixed, begun, completed or checked in. */
function stays(row: Row, checkedIn: ReadonlySet<string>, now: Date): boolean {
  return row.fixed || row.startAt! <= now || row.status === 'completed' || checkedIn.has(row.id)
}

async function checkedInIds(): Promise<Set<string>> {
  const rows = await db.select({ eventId: checkIns.eventId }).from(checkIns)
  return new Set(rows.flatMap(({ eventId }) => eventId ?? []))
}

async function checkIn(eventId: string, now: Date): Promise<void> {
  await db.insert(checkIns).values({ userId: OWNER, eventId, occurredAt: now, results: [] })
}

/** A day holds at most `most` sessions, and one still ahead at least a session a time. */
function miscounted(
  day: string,
  after: readonly Row[],
  times: number,
  most: number,
  now: Date,
): string[] {
  const count = after.filter((row) => dayOf(row) === day).length
  const least = at(day, 0) > now ? times : 0
  return count > most || count < least ? [`${day}: ${count} sessions, ${least} to ${most}`] : []
}

/** What a save broke, in words; empty when all holds. */
function broken(
  before: readonly Row[],
  after: readonly Row[],
  stored: Times,
  times: Times,
  checkedIn: ReadonlySet<string>,
  now: Date,
): string[] {
  const found: string[] = []
  const held = (row: Row): boolean => stays(row, checkedIn, now)
  for (const day of [MON, WED]) {
    const rows = after.filter((row) => dayOf(row) === day)
    const starts = rows.map(({ startAt }) => +startAt!)
    if (new Set(starts).size !== starts.length) found.push(`${day}: two at one start`)
    const planned = plannedOn(day, times)
    // No more than it had, or than it has times beside those that stay of a removed one.
    const had = before.filter((row) => dayOf(row) === day)
    const slots = [...planned.values()]
    // Removed now, or before: then nothing planned its start when the save began.
    const planBefore = [...plannedOn(day, stored).keys()]
    const removed = had.filter(
      (row) =>
        held(row) && (!slots.includes(row.seriesSlot) || !planBefore.includes(+row.startAt!)),
    ).length
    const most = Math.max(had.length, planned.size + removed)
    found.push(...miscounted(day, after, planned.size, most, now))
    for (const [start, slot] of planned) {
      if (start <= +now || starts.includes(start)) continue
      const holds = rows.some((row) => row.seriesSlot === slot && held(row))
      if (!holds) found.push(`${new Date(start).toISOString()}: no session`)
    }
    for (const row of rows) {
      const staying = held(row)
      const own = planned.get(+row.startAt!)
      if (own === undefined && !staying) found.push(`${row.startAt!.toISOString()}: not planned`)
      if (own !== undefined && own !== row.seriesSlot) {
        found.push(`${row.startAt!.toISOString()}: #${row.seriesSlot}, planned as #${own}`)
      }
      const looser = before.some(
        (old) =>
          dayOf(old) === day &&
          old.visibility === 'private' &&
          (old.title === row.title || +old.startAt! === +row.startAt!),
      )
      // One that stays keeps the sharing it had.
      const same = before.find(({ id }) => id === row.id)
      const untouched = staying && same?.visibility === row.visibility
      if (looser && !untouched && row.visibility !== 'private') {
        found.push(`${row.startAt!.toISOString()} ${row.title}: looser`)
      }
    }
  }
  return found
}

describe('saves that change the times of a series', () => {
  it('leave each planned time one session, no looser, and send no reminder again', async () => {
    const failures: string[] = []
    let refused = 0
    for (let seed = 0; seed < RUNS; seed += 1) {
      const roll = dice(seed)
      const id = await created([
        { slot: 1, startMinutes: STARTS[3]!, durationMin: LENGTH, title: 'Evening' },
      ])
      const now = new Date(roll.pick(CLOCKS))
      vi.setSystemTime(now)
      const rows = await weekRows(id)
      if (roll.below(2) === 0) {
        await db
          .update(events)
          .set({ fixed: true })
          .where(eq(events.id, roll.pick(rows).id))
      }
      if (roll.below(3) === 0) await checkIn(roll.pick(rows).id, now)
      if (roll.below(2) === 0) {
        const { id: cut } = roll.pick(rows)
        await db.update(events).set({ visibility: 'private' }).where(eq(events.id, cut))
      }
      for (let step = 0; step < SAVES; step += 1) {
        await claimDueReminders(now)
        const before = await weekRows(id)
        const sent = before.flatMap((row) => (row.reminderSentAt ? [+row.startAt!] : []))
        const stored = await storedTimes(id)
        const next = edited(stored, before.map(minutesOf), roll)
        const result = await updateSeriesFor(OWNER, { id, expectedSlots: stored.slots, ...next })
        const after = await weekRows(id)
        const what = `seed ${seed}, save ${step}`
        if ('error' in result) {
          refused += 1
          if (JSON.stringify(after) !== JSON.stringify(before)) failures.push(`${what}: refused`)
          continue
        }
        const faults = broken(
          before,
          after,
          stored,
          await storedTimes(id),
          await checkedInIds(),
          now,
        )
        const again = await claimDueReminders(new Date(+now + MINUTE_MS))
        if (again.some(({ startAt }) => sent.includes(+startAt))) faults.push('reminded again')
        failures.push(...faults.map((fault) => `${what}: ${fault}`))
      }
    }
    expect(failures).toEqual([])
    // Only a day whose times the sessions cannot tell apart is refused.
    expect(refused).toBeLessThan(RUNS / 10)
  }, 300_000)
})

describe('saves of a series with one time a day', () => {
  it('leave the rows they always have', async () => {
    const lines: string[] = []
    for (let seed = 0; seed < ONE_TIME_RUNS; seed += 1) {
      const roll = dice(seed)
      const id = await created([])
      const now = new Date(roll.pick(CLOCKS))
      vi.setSystemTime(now)
      const [first, ...rest] = await weekRows(id)
      const marked = roll.pick([first!, ...rest])
      const mark = roll.pick(['fixed', 'private', 'done', 'checked in', 'moved', 'none'] as const)
      const minutes = roll.pick(STARTS)
      const moved = at(dayOf(marked), minutes)
      if (mark === 'checked in') {
        await db
          .insert(checkIns)
          .values({ userId: OWNER, eventId: marked.id, occurredAt: now, results: [] })
      } else if (mark !== 'none') {
        const sets = {
          fixed: { fixed: true, visibility: 'busy' },
          private: { visibility: 'private' },
          done: { status: 'completed' },
          moved: { startAt: moved, endAt: new Date(+moved + LENGTH * MINUTE_MS) },
        } as const
        await db.update(events).set(sets[mark]).where(eq(events.id, marked.id))
      }
      await claimDueReminders(now)
      const names = new Map((await weekRows(id)).map((row, index) => [row.id, `row ${index}`]))
      lines.push(`seed ${seed}, ${now.toISOString()}, ${mark}`)
      for (let step = 0; step < 2; step += 1) {
        const fields = roll.pick([
          { startMinutes: roll.pick(STARTS) },
          { startMinutes: roll.pick(STARTS), weekdays: [roll.pick([MONDAY, WEDNESDAY])] },
          { durationMin: LENGTH * 2, visibility: 'busy' as const },
          { weekdays: [MONDAY, WEDNESDAY], title: 'Renamed' },
        ])
        const result = await updateSeriesFor(OWNER, { id, ...fields })
        lines.push(`  ${JSON.stringify(fields)} ${'error' in result ? result.error : 'saved'}`)
        for (const row of await weekRows(id)) {
          const { startAt, endAt, seriesSlot, title, visibility, fixed, status } = row
          const name = names.get(row.id) ?? 'new'
          const sent = row.reminderSentAt === null ? 'to send' : 'sent'
          lines.push(
            `    ${startAt!.toISOString()} ${endAt!.toISOString()} #${seriesSlot} ${title} ${visibility} ${fixed} ${status} ${name} ${sent}`,
          )
        }
      }
    }
    await expect(`${lines.join('\n')}\n`).toMatchFileSnapshot('./__snapshots__/series-one-time.txt')
  }, 300_000)
})

describe('saves of a series with one time a day and two sessions on one day', () => {
  it('keep one, or those that stay', async () => {
    const failures: string[] = []
    for (let seed = 0; seed < DRAGGED_RUNS; seed += 1) {
      const roll = dice(seed)
      const id = await created([])
      const now = new Date(roll.pick(CLOCKS.slice(0, 2)))
      vi.setSystemTime(now)
      const [monday, wednesday] = await weekRows(id)
      // Wednesday's session, moved onto Monday by hand.
      const start = at(MON, roll.pick(STARTS.slice(1)))
      await db
        .update(events)
        .set({ startAt: start, endAt: new Date(+start + LENGTH * MINUTE_MS) })
        .where(eq(events.id, wednesday!.id))
      const marked = roll.pick([monday!, wednesday!])
      const mark = roll.pick(['fixed', 'begun', 'none'] as const)
      if (mark === 'fixed') {
        await db.update(events).set({ fixed: true }).where(eq(events.id, marked.id))
      }
      for (let step = 0; step < SAVES; step += 1) {
        const before = await weekRows(id)
        const startMinutes = roll.pick([...STARTS, ...before.map(minutesOf)])
        const result = await updateSeriesFor(OWNER, {
          id,
          startMinutes,
          durationMin: LENGTH + step + 1,
        })
        if ('error' in result) {
          failures.push(`seed ${seed}, save ${step}: ${String(result.error)}`)
          continue
        }
        const after = await weekRows(id)
        const held = (row: Row): boolean => row.fixed || row.startAt! <= now
        const most = (day: string): number =>
          Math.max(1, before.filter((row) => dayOf(row) === day && held(row)).length)
        failures.push(
          ...[MON, WED]
            .flatMap((day) => miscounted(day, after, 1, most(day), now))
            .map((fault) => `seed ${seed}, save ${step}: ${fault}`),
        )
      }
    }
    expect(failures).toEqual([])
  }, 300_000)
})
