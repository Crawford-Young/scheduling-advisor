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
import { fixedSessionInTheWay } from '@/lib/refusals'
import { wallClockToUtc, zonedWallClock } from '@/lib/series-generation'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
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
const TITLES = ['Morning', 'Evening', 'Late', 'Night']
/** How a refused save names the session in its way. */
const NAMED = new Intl.DateTimeFormat('en-US', {
  timeZone: 'UTC',
  weekday: 'short',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
})
const LOOSEST_FIRST = ['public', 'friends', 'busy', 'private']
const RUNS = 120
const ONE_TIME_RUNS = 60
const DRAGGED_RUNS = 60
const TITLED_RUNS = 200
const SAVES = 3
/** Seeds this far apart share no roll: one seed's rolls are the next one's, a step on. */
const SEED_STRIDE = 1019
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
  readonly title: string
  readonly startMinutes: number
  readonly durationMin: number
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
    title: TITLES[0]!,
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
  const { title, startMinutes, durationMin, slots } = row!
  return { title, startMinutes, durationMin, slots: slots as Slot[] }
}

/**
 * A next set of starts: two swap, one is narrowed to a weekday, added, removed or
 * moved, the first takes its start as it moves on, or it goes as the first two
 * move. A new start is often one of `old`, where a session still stands.
 */
function moved(times: Times, old: number[], { below, pick }: Dice): Times {
  const { startMinutes, slots } = times
  const taken = [startMinutes, ...slots.map((slot) => slot.startMinutes)]
  const reused = old.filter((start) => !taken.includes(start))
  const unused = STARTS.filter((start) => !taken.includes(start))
  const free = pick(reused.length > 0 && below(2) === 0 ? reused : unused)
  const index = below(slots.length)
  const chosen = slots[index]
  const others = slots.filter((slot) => slot !== chosen)
  // Two times of one title are two sessions, so what one shares says nothing of the other.
  const title = TITLES.find(
    (name) => name !== times.title && slots.every((slot) => slot.title !== name),
  )
  const added = { slot: 90, startMinutes: free, durationMin: LENGTH, title }
  if (chosen === undefined) return { ...times, slots: [added] }
  const kind = pick([
    'swap',
    'narrow',
    'add',
    'remove',
    'move',
    'move first',
    'replace first',
    'move up',
    'move on',
  ])
  const withChosen = (change: Partial<Slot>): Slot[] =>
    slots.map((slot) => (slot === chosen ? { ...slot, ...change } : slot))
  switch (kind) {
    case 'swap':
      return {
        ...times,
        startMinutes: chosen.startMinutes,
        slots: withChosen({ startMinutes }),
      }
    case 'narrow':
      return { ...times, slots: withChosen({ weekdays: [pick([MONDAY, WEDNESDAY])] }) }
    case 'add':
      return { ...times, slots: slots.length > 2 ? others : [...slots, added] }
    case 'remove':
      return { ...times, slots: others }
    case 'move':
      return { ...times, slots: withChosen({ startMinutes: free }) }
    case 'move first':
      return { ...times, startMinutes: free }
    case 'move up':
      return {
        ...times,
        startMinutes: chosen.startMinutes,
        slots: withChosen({ startMinutes: free }),
      }
    case 'move on': {
      const later = pick(unused.filter((start) => start !== free))
      const [second, ...rest] = others
      return {
        ...times,
        startMinutes: free,
        slots: second === undefined ? [] : [{ ...second, startMinutes: later }, ...rest],
      }
    }
    default:
      return { ...times, startMinutes: chosen.startMinutes, slots: others }
  }
}

/** `times` with the title of time `slot` set to `title`; 0 is the series' own. */
function titled(times: Times, slot: number, title: string): Times {
  if (slot === 0) return { ...times, title }
  const slots = times.slots.map((entry) => (entry.slot === slot ? { ...entry, title } : entry))
  return { ...times, slots }
}

function titleOf({ title, slots }: Times, slot: number): string {
  return slots.find((entry) => entry.slot === slot)?.title ?? title
}

/** `times` with two titles exchanged, or one time renamed: to a title of `before`, often, that another has or had. */
function retitled(times: Times, before: Times, { below, pick }: Dice): Times {
  const numbers = [0, ...times.slots.map(({ slot }) => slot)]
  const one = pick(numbers)
  const others = numbers.filter((slot) => slot !== one)
  if (others.length > 0 && below(2) === 0) {
    const other = pick(others)
    return titled(titled(times, one, titleOf(times, other)), other, titleOf(times, one))
  }
  const had = [before.title, ...before.slots.map(({ slot }) => titleOf(before, slot))]
  return titled(times, one, pick(below(3) === 0 ? TITLES : had))
}

/** A next set of times: titles alone, starts alone, or both, some with a new length. */
function edited(times: Times, old: number[], roll: Dice): Times {
  const kind = roll.pick(['titles', 'starts', 'starts', 'both', 'both'])
  const placed = kind === 'titles' ? times : moved(times, old, roll)
  const named = kind === 'starts' ? placed : retitled(placed, times, roll)
  if (kind === 'titles' && roll.below(3) > 0) return named
  const [longer] = named.slots
  if (roll.below(4) > 0 || longer === undefined) return named
  const durationMin = longer.durationMin + 1
  return {
    ...named,
    slots: named.slots.map((slot) => (slot === longer ? { ...slot, durationMin } : slot)),
  }
}

/** Whether a save changes titles alone. */
function onlyTitles(before: Times, after: Times): boolean {
  const untitled = ({ startMinutes, durationMin, slots }: Times): string =>
    JSON.stringify([startMinutes, durationMin, slots.map((slot) => ({ ...slot, title: '' }))])
  return untitled(before) === untitled(after)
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

function strictness({ visibility }: Row): number {
  return LOOSEST_FIRST.indexOf(visibility)
}

/**
 * The sessions of its day before the save that `row` may be no looser than. One
 * that keeps its title: itself. One whose time, or whose start, keeps its title:
 * the session there. Any other has a new title: every session that had it. A
 * session made at a start is held to the one that stood there too.
 */
function heldTo(row: Row, had: readonly Row[], stored: Times): Row[] {
  const namesakes = had.filter(({ title }) => title === row.title)
  const same = had.find(({ id }) => id === row.id)
  if (same?.title === row.title) return [same]
  if (same !== undefined) return [same, ...namesakes]
  const there = had.filter(({ startAt }) => +startAt! === +row.startAt!)
  if (there.some((old) => namesakes.includes(old))) return there
  const planned = plannedOn(dayOf(row), stored)
  const kept = [...planned.values()].includes(row.seriesSlot)
  return kept && titleOf(stored, row.seriesSlot) === row.title
    ? [...there, ...namesakes.filter(({ seriesSlot }) => seriesSlot === row.seriesSlot)]
    : [...there, ...namesakes]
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
  for (const row of before) {
    if (held(row) && !after.some(({ id }) => id === row.id)) {
      found.push(`${row.startAt!.toISOString()} ${row.title}: gone`)
    }
  }
  for (const day of [MON, WED]) {
    const rows = after.filter((row) => dayOf(row) === day)
    const starts = rows.map(({ startAt }) => +startAt!)
    if (new Set(starts).size !== starts.length) found.push(`${day}: two at one start`)
    const planned = plannedOn(day, times)
    // No more than it had and one for each time ahead that had none, or than it has
    // times beside those that stay of a removed one.
    const had = before.filter((row) => dayOf(row) === day)
    const slots = [...planned.values()]
    const empty = [...planned].filter(
      ([start, slot]) => start > +now && had.every(({ seriesSlot }) => seriesSlot !== slot),
    ).length
    // Removed now, or before: then nothing planned its start when the save began.
    const planBefore = plannedOn(day, stored)
    const removed = had.filter(
      (row) => held(row) && (!slots.includes(row.seriesSlot) || !planBefore.has(+row.startAt!)),
    ).length
    const most = Math.max(had.length + empty, planned.size + removed)
    found.push(...miscounted(day, after, planned.size, most, now))
    // One whose time is now a start already past gets no other.
    const over = [...planned].flatMap(([start, slot]) => (start <= +now ? [slot] : []))
    const went = had.filter(
      ({ id, seriesSlot }) => !over.includes(seriesSlot) && rows.every((row) => row.id !== id),
    ).length
    const made = rows.filter((row) => had.every(({ id }) => id !== row.id)).length
    for (const [start, slot] of planned) {
      if (start <= +now || starts.includes(start)) continue
      // One that stays can stand for it: as it did before the save, or while no
      // removed session is left without one made.
      const stood =
        planBefore.get(start) === slot && had.every(({ startAt }) => +startAt! !== start)
      const holds =
        rows.some((row) => row.seriesSlot === slot && held(row)) && (stood || went <= made)
      if (!holds) found.push(`${new Date(start).toISOString()}: no session`)
    }
    for (const row of rows) {
      const staying = held(row)
      const own = planned.get(+row.startAt!)
      if (own === undefined && !staying) found.push(`${row.startAt!.toISOString()}: not planned`)
      if (own !== undefined && own !== row.seriesSlot) {
        found.push(`${row.startAt!.toISOString()}: #${row.seriesSlot}, planned as #${own}`)
      }
    }
  }
  return [...found, ...loosened(before, after, stored)]
}

/** The sessions a save left sharing more than those they are held to. */
function loosened(before: readonly Row[], after: readonly Row[], stored: Times): string[] {
  return after.flatMap((row) => {
    const had = before.filter((old) => dayOf(old) === dayOf(row))
    const looser = heldTo(row, had, stored).some((old) => strictness(old) > strictness(row))
    return looser ? [`${row.startAt!.toISOString()} ${row.title} ${row.visibility}: looser`] : []
  })
}

/** What a save of titles alone broke: every session stands where it stood, and no other. */
function unplaced(before: readonly Row[], after: readonly Row[], stored: Times): string[] {
  const places = (rows: readonly Row[]): string =>
    JSON.stringify(rows.map(({ id, startAt, endAt }) => [startAt, endAt, id]))
  const found = places(before) === places(after) ? [] : ['titles alone moved a session']
  return [...found, ...loosened(before, after, stored)]
}

/**
 * Whether a refused save was one a Fixed session still to come was in the way of:
 * the one the answer names, whose time moves on that day while a session the
 * save can remove would go without one.
 */
function rightlyRefused(
  error: unknown,
  before: readonly Row[],
  times: Times,
  checkedIn: ReadonlySet<string>,
  now: Date,
): boolean {
  return before.some((row) => {
    const planned = plannedOn(dayOf(row), times)
    return (
      error === fixedSessionInTheWay(NAMED.format(row.startAt!)) &&
      stays(row, checkedIn, now) &&
      !stays({ ...row, fixed: false }, checkedIn, now) &&
      !planned.has(+row.startAt!) &&
      [...planned.values()].includes(row.seriesSlot) &&
      before.some((other) => dayOf(other) === dayOf(row) && !stays(other, checkedIn, now))
    )
  })
}

/** Marks some of `rows` by hand: Fixed, completed, checked in, or with a sharing of their own. */
async function markSome(rows: readonly Row[], { below, pick }: Dice, now: Date): Promise<void> {
  const set = (values: Partial<typeof events.$inferInsert>) =>
    db
      .update(events)
      .set(values)
      .where(eq(events.id, pick(rows).id))
  if (below(2) === 0) await set({ fixed: true })
  if (below(4) === 0) await set({ fixed: true })
  if (below(4) === 0) await set({ status: 'completed' })
  if (below(3) === 0) await checkIn(pick(rows).id, now)
  if (below(2) === 0) await set({ visibility: 'private' })
  if (below(3) === 0) await set({ visibility: pick(['private', 'busy', 'public'] as const) })
}

describe('saves that change the times of a series', () => {
  it('leave each planned time one session, no looser, and send no reminder again', async () => {
    const failures: string[] = []
    let refused = 0
    for (let seed = 0; seed < RUNS; seed += 1) {
      const roll = dice(seed * SEED_STRIDE)
      const extra = [
        { slot: 1, startMinutes: STARTS[3]!, durationMin: LENGTH, title: TITLES[1] },
        { slot: 2, startMinutes: STARTS[5]!, durationMin: LENGTH, title: TITLES[2] },
      ]
      const id = await created(extra.slice(0, 1 + roll.below(2)))
      const now = new Date(roll.pick(CLOCKS))
      vi.setSystemTime(now)
      await markSome(await weekRows(id), roll, now)
      for (let step = 0; step < SAVES; step += 1) {
        await claimDueReminders(now)
        const stored = await storedTimes(id)
        const next = edited(stored, (await weekRows(id)).map(minutesOf), roll)
        const checkedIn = await checkedInIds()
        const still = onlyTitles(stored, next)
        if (still && step === SAVES - 1) {
          // One deleted by hand stays deleted.
          const spare = (await weekRows(id)).find((row) => !stays(row, checkedIn, now))
          if (spare) await db.delete(events).where(eq(events.id, spare.id))
        }
        const before = await weekRows(id)
        const sent = before.flatMap((row) => (row.reminderSentAt ? [+row.startAt!] : []))
        const result = await updateSeriesFor(OWNER, { id, expectedSlots: stored.slots, ...next })
        const after = await weekRows(id)
        const what = `seed ${seed}, save ${step}`
        if ('error' in result) {
          refused += 1
          if (JSON.stringify(after) !== JSON.stringify(before)) failures.push(`${what}: refused`)
          if (!rightlyRefused(result.error, before, next, checkedIn, now)) {
            failures.push(`${what}: ${JSON.stringify(result.error)}`)
          }
          continue
        }
        const faults = still
          ? unplaced(before, after, stored)
          : broken(before, after, stored, await storedTimes(id), checkedIn, now)
        const again = await claimDueReminders(new Date(+now + MINUTE_MS))
        if (again.some(({ startAt }) => sent.includes(+startAt))) faults.push('reminded again')
        failures.push(...faults.map((fault) => `${what}: ${fault}`))
      }
    }
    expect(failures).toEqual([])
    // Only a day where a Fixed session still to come keeps a time another would go without is refused.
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

/** Sundays and Mondays: New York's clocks change on the 14th of March 2027, Auckland's on the 4th of April. */
const PLACES = [
  { zone: 'UTC', clocks: ['2027-02-28T12:00:00Z', '2027-03-01T12:00:00Z'] },
  { zone: 'Asia/Kolkata', clocks: ['2027-02-28T03:00:00Z', '2027-03-01T08:00:00Z'] },
  { zone: 'America/New_York', clocks: ['2027-03-13T17:00:00Z', '2027-03-14T18:00:00Z'] },
  { zone: 'Pacific/Auckland', clocks: ['2027-04-03T04:00:00Z', '2027-04-04T02:00:00Z'] },
]
const SUNDAY = 0
/** Hours a day's clocks can skip or repeat, and ones they cannot. */
const HOURS = [1, 2, 8, 10, 14, 18, 20, 22].map((hour) => hour * HOUR)
const NAMES = ['Run', 'Therapy', 'Walk']
const LEVELS = ['public', 'friends', 'busy', 'private'] as const
/** Sessions this near the clock are the ones marked by hand. */
const NEAR_MS = 2 * 24 * HOUR * MINUTE_MS

type SeriesRow = typeof eventSeries.$inferSelect
type Session = Pick<Row, 'title' | 'visibility' | 'locationVisible'>

/** The local date of a session in `zone`. */
function localDayIn(zone: string): (row: Pick<Row, 'startAt'>) => string {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone: zone })
  return ({ startAt }) => format.format(startAt!)
}

/** The title a time had on the weekday of `day`: its own there, its own, or the series'. */
function titleOnDay(series: SeriesRow, day: string, slot: number): string | undefined {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay()
  const own = series.dayVariants.find(
    (entry) => entry.weekday === weekday && (entry.slot ?? 0) === slot,
  )
  const extra = series.slots.find((entry) => entry.slot === slot)
  if (slot !== 0 && extra === undefined) return undefined
  return own?.title ?? extra?.title ?? series.title
}

/**
 * What a save must leave of the rule "a session takes the sharing its new title
 * had that day", told from the rows before and after alone: one with a title new
 * to it, or that the save moved to another day, is no looser than any that had the
 * title that day. While the save names no sharing, each session kept also ends no
 * stricter than that and itself.
 */
function offTheRule(
  before: readonly Row[],
  after: readonly Row[],
  series: SeriesRow,
  sharingSent: boolean,
): string[] {
  const dayIn = localDayIn(series.timeZone!)
  const strictest = (sessions: readonly Session[]): string => {
    const level = LOOSEST_FIRST.findLast((name) => sessions.some((one) => one.visibility === name))
    return `${level} ${sessions.every(({ locationVisible }) => locationVisible)}`
  }
  return after.flatMap((row) => {
    const day = dayIn(row)
    const old = before.find(({ id }) => id === row.id)
    const namesakes = before.filter((one) => one.title === row.title && dayIn(one) === day)
    const known =
      old === undefined
        ? titleOnDay(series, day, row.seriesSlot) === row.title &&
          namesakes.some(({ seriesSlot }) => seriesSlot === row.seriesSlot)
        : old.title === row.title && dayIn(old) === day
    const held = known ? [] : namesakes
    const found = strictest([row])
    const exact = old !== undefined && !sharingSent
    const least = strictest([exact ? old : row, ...held])
    return found === least ? [] : [`${day} ${row.title}: ${found}, not ${least}`]
  })
}

/** `row`'s start and end `hours` later. */
function hoursOn({ startAt, endAt }: Row, hours: number): Pick<Row, 'startAt' | 'endAt'> {
  const later = (at: Date): Date => new Date(+at + hours * HOUR * MINUTE_MS)
  return { startAt: later(startAt!), endAt: later(endAt!) }
}

/** Marks sessions near the clock by hand, so that some of a day stay, some are stricter, some have a name of their own and some another time. */
async function markNear(rows: readonly Row[], { below, pick }: Dice, now: Date): Promise<void> {
  for (const row of rows) {
    const set = {
      ...(below(2) === 0 ? { fixed: true } : {}),
      ...(below(4) === 0 ? { status: 'completed' as const } : {}),
      ...(below(2) === 0 ? { visibility: pick(LEVELS) } : {}),
      ...(below(6) === 0 ? { locationVisible: false } : {}),
      ...(below(4) === 0 ? { title: pick(NAMES) } : {}),
      ...(below(6) === 0 ? hoursOn(row, 2) : {}),
    }
    if (Object.keys(set).length > 0) await db.update(events).set(set).where(eq(events.id, row.id))
    if (below(8) === 0) await checkIn(row.id, now)
  }
}

/** The series takes the start and title of `chosen`, a time it then has no more. */
function takesPlace(slots: readonly Slot[], chosen: Slot): object {
  const { title, startMinutes } = chosen
  return { title, startMinutes, slots: slots.filter((slot) => slot !== chosen) }
}

/** The fields of a save of the whole series: `title`, a new start, both, two exchanged, a time that takes the first's place, or one added. */
function wholeSave(series: SeriesRow, title: string, { below, pick }: Dice): object {
  const slots = series.slots as Slot[]
  const { startMinutes } = series
  const chosen = slots[below(slots.length)]
  const others = slots.filter((slot) => slot !== chosen)
  const taken = [startMinutes, ...slots.map((slot) => slot.startMinutes)]
  const free = pick(HOURS.filter((start) => !taken.includes(start)))
  const kind = pick(['rename', 'rename', 'move', 'start', 'exchange', 'take', 'add'])
  if (kind === 'move') return { title, startMinutes: free }
  if (kind === 'start') return { startMinutes: free }
  if (kind === 'add' && slots.length < 2) {
    return { slots: [...slots, { slot: 90, startMinutes: free, durationMin: LENGTH, title }] }
  }
  if (chosen === undefined || kind === 'rename' || kind === 'add') return { title }
  return kind === 'exchange'
    ? { title: chosen.title, slots: [...others, { ...chosen, title: series.title }] }
    : takesPlace(slots, chosen)
}

/** `row`'s start and end as many days on as `days`, at the same time of day in `zone`. */
function daysOn(zone: string, { startAt, endAt }: Row, days: number): object {
  const { year, month, day, hour, minute } = zonedWallClock(zone, startAt!)
  const start = wallClockToUtc(zone, year, month, day + days, hour, minute, 0, 0)
  const end = new Date(+start + (+endAt! - +startAt!))
  return { startAt: start.toISOString(), endAt: end.toISOString(), allowFixed: true }
}

describe('saves that rename or move sessions, through each way to save a series', () => {
  it('leave each the sharing its title had on the day it is on', async () => {
    const failures: string[] = []
    const saved = { series: 0, all: 0, moved: 0, day: 0 }
    for (let seed = 0; seed < TITLED_RUNS; seed += 1) {
      const roll = dice(seed * SEED_STRIDE)
      const { below, pick } = roll
      const { zone, clocks } = pick(PLACES)
      await freshOwner()
      const now = new Date(pick(clocks))
      // A third begin with a save that leaves the series one time a day, the sessions that stay
      // beside it. A third have one time a day all along, a session done early under a name of
      // its own, and begin with a save that gives the series that name and a new start.
      const shape = pick(['back', 'one', 'any'] as const)
      const extra = { back: 1, one: 0, any: below(3) }[shape]
      const [first, ...more] = [0, 1, 2].map((slot) => ({
        slot,
        startMinutes: HOURS[(seed + slot * 3) % HOURS.length]!,
        durationMin: LENGTH,
        title: NAMES[(seed + slot) % NAMES.length]!,
      }))
      // Made two days before, so the sessions of the clock's own day stand.
      vi.setSystemTime(new Date(+now - NEAR_MS))
      const made = await createSeriesFor(OWNER, {
        title: first!.title,
        freq: 'weekly',
        weekdays: [SUNDAY, MONDAY],
        startMinutes: first!.startMinutes,
        durationMin: LENGTH,
        timeZone: zone,
        visibility: pick(LEVELS),
        locationVisible: true,
        slots: more.slice(0, extra),
      })
      if (!('data' in made)) throw new Error('the series was not created')
      const { id } = made.data
      const allRows = () =>
        db.select().from(events).where(eq(events.seriesId, id)).orderBy(asc(events.startAt))
      const near = (rows: readonly Row[]): Row[] =>
        rows.filter(({ startAt }) => Math.abs(+startAt! - +now) < NEAR_MS)
      vi.setSystemTime(now)
      await markNear(near(await allRows()), roll, now)
      const ahead = (await allRows()).find(({ startAt }) => +startAt! > +now)!
      if (shape === 'one') {
        await db
          .update(events)
          .set({ ...hoursOn(ahead, 2), title: pick(NAMES), status: 'completed' })
          .where(eq(events.id, ahead.id))
      }
      for (let step = 0; step < SAVES; step += 1) {
        const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
        const before = await allRows()
        const close = near(before)
        // Moved a day at a time, a week's sessions can end up away from the clock.
        if (close.length === 0) break
        const leaving = shape === 'back' && step === 0
        const following = shape === 'one' && step === 0
        const way =
          leaving || following ? 'series' : pick(['series', 'all', 'moved', 'day'] as const)
        const sharing =
          following || (!leaving && way !== 'day' && below(3) === 0)
            ? { visibility: pick(LEVELS) }
            : {}
        // Often one a session near the clock has.
        const title = below(3) === 0 ? pick(NAMES) : pick(close).title
        const edited = pick(close)
        const eventId = edited.id
        // A series with one time a day alone can move to another day.
        const onto = daysOn(zone, edited, pick([-1, 1]))
        const renamed = below(2) === 0 ? { title } : {}
        const slots = series!.slots as Slot[]
        const whole = (): object => {
          if (leaving) return takesPlace(slots, slots[0]!)
          if (!following) return wholeSave(series!, title, roll)
          const { title: its } = before.find((row) => row.id === ahead.id)!
          return {
            title: its,
            startMinutes: pick(HOURS.filter((at) => at !== series!.startMinutes)),
          }
        }
        const save = {
          series: () =>
            updateSeriesFor(OWNER, {
              id,
              expectedSlots: series!.slots,
              ...whole(),
              ...sharing,
            }),
          all: () => updateSeriesOccurrencesFor(OWNER, { eventId, fields: { title, ...sharing } }),
          moved: () =>
            updateSeriesOccurrencesFor(OWNER, {
              eventId,
              ...onto,
              fields: { ...renamed, ...sharing },
            }),
          day: () => updateSeriesDayFor(OWNER, { eventId, title }),
        }
        const result = await save[way]()
        const after = await allRows()
        const what = `seed ${seed}, save ${step}, ${way}, ${zone}`
        if ('error' in result) {
          if (JSON.stringify(after) !== JSON.stringify(before)) failures.push(`${what}: refused`)
          continue
        }
        saved[way] += 1
        const [fault] = offTheRule(before, after, series!, 'visibility' in sharing)
        const shared = 'visibility' in sharing ? 'with sharing' : 'titles alone'
        if (fault !== undefined) failures.push(`${what}, ${shared}: ${fault}`)
      }
    }
    expect(failures).toEqual([])
    // Each way is run enough to tell. Most of its saves go through, but for the moves
    // to another day, which a series with several times a day refuses.
    const { moved, ...others } = saved
    expect(Math.min(...Object.values(others))).toBeGreaterThan(TITLED_RUNS / 3)
    expect(moved).toBeGreaterThan(TITLED_RUNS / 6)
  }, 300_000)
})
