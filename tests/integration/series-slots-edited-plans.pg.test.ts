import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// The session plans a person edited by hand, through a save of a series with
// several times a day (docs/agents/series-and-habits.md, "Pairing" and "A rule
// edit keeps a plan edited by hand"), against a real Postgres: each session
// keeps its own plan and never the one of another time of its day, and one
// whose time goes is named first. Only `next/cache`, `server-only` and the
// session reads are mocked, and the clock stands still.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn(async () => 'ok') }))

import { and, asc, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks, googleImportCalendars, users } from '@/db/schema'
import { EDITED_PLANS_ERROR, editedPlansOf } from '@/lib/edited-plans'
import { SERIES_CHANGED } from '@/lib/refusals'
import { findExerciseBlock, type DetailBlock } from '@/lib/schemas/detail-blocks'
import type { SessionItem, SessionPlan } from '@/lib/schemas/session-plan'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor } from '@/server/core/series-edit'
import { saveSessionPlanFor } from '@/server/core/session-plan'
import { generateEvents } from '@/server/generation'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '58110000-0000-4000-8000-000000000058'
const MONDAY = 1
const WEDNESDAY = 3
const HOUR = 60
const SEVEN = 7 * HOUR
const NINE = 9 * HOUR
const TEN = 10 * HOUR
const ONE_PM = 13 * HOUR
const SIX_PM = 18 * HOUR
const SEVEN_PM = 19 * HOUR
const LENGTH = 30
const DAY_MS = 24 * 60 * 60_000
/** A Sunday: the first Monday and Wednesday are the next days. */
const SUNDAY = new Date('2027-02-28T12:00:00Z')
const MON = '2027-03-01'
const WED = '2027-03-03'
const NEXT_MON = '2027-03-08'
const SERIES_UPDATE = 'update "event_series"'
const TITLE = 'Stretch'
const MORNING_PLAN = 'By hand, morning'
const EVENING_PLAN = 'By hand, evening'

const morning = { startMinutes: NINE, durationMin: LENGTH }
const evening = { slot: 1, startMinutes: SIX_PM, durationMin: LENGTH, title: 'Evening' }

function at(day: string, minutes: number): Date {
  return new Date(Date.parse(`${day}T00:00:00Z`) + minutes * 60_000)
}

function item(id: string, name: string, holdSec = 30): SessionItem {
  return { id, name, dose: { kind: 'hold', holds: 3, holdSec }, cues: [] }
}

function planOf(...items: SessionItem[]): SessionPlan {
  return { routes: [{ id: 'main', name: 'Main', items }] } as SessionPlan
}

const BRIDGE = item('bridge', 'Bridge')
const SERIES_PLAN = planOf(item('plank', 'Plank'), BRIDGE)
const byHand = (name: string): SessionPlan => planOf(item('plank', name), BRIDGE)

function exercise(plan: SessionPlan): DetailBlock[] {
  return [{ id: 'ex', kind: 'exercise', plan, shared: true }]
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: SUNDAY })
  await db.delete(users)
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-5811@example.test', name: 'Owner', timezone: 'UTC' })
})

afterEach(() => {
  vi.useRealTimers()
  restoreFetch()
})

/** Mondays and Wednesdays at 09:00 and 18:00, shared with friends, with one plan. */
async function seed(fields: object = {}): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: TITLE,
    freq: 'weekly',
    weekdays: [MONDAY, WEDNESDAY],
    ...morning,
    timeZone: 'UTC',
    visibility: 'friends',
    details: exercise(SERIES_PLAN),
    slots: [evening],
    ...fields,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

async function dayRows(id: string, day: string) {
  const rows = await db
    .select()
    .from(events)
    .where(eq(events.seriesId, id))
    .orderBy(asc(events.startAt), asc(events.seriesSlot))
  return rows.filter(({ startAt }) => startAt!.toISOString().startsWith(day))
}

async function rowAt(id: string, day: string, minutes: number) {
  return (await dayRows(id, day)).find(({ startAt }) => +startAt! === +at(day, minutes))!
}

async function writeByHand(id: string, day: string, minutes: number, name: string) {
  const { id: eventId } = await rowAt(id, day, minutes)
  const saved = await saveSessionPlanFor(OWNER, { eventId, base: SERIES_PLAN, plan: byHand(name) })
  expect(saved).toEqual({ data: { success: true } })
  return eventId
}

/** Monday's two sessions, each with a plan of its own. */
async function bothEdited(fields: object = {}) {
  const id = await seed(fields)
  const first = await writeByHand(id, MON, NINE, MORNING_PLAN)
  const second = await writeByHand(id, MON, SIX_PM, EVENING_PLAN)
  return { id, first, second }
}

/** The day's sessions as "HH:MM #slot first exercise". */
async function plans(id: string, day: string): Promise<string[]> {
  return (await dayRows(id, day)).map(({ startAt, seriesSlot, details }) => {
    const [first] = findExerciseBlock(details)!.plan.routes[0]!.items
    return `${startAt!.toISOString().slice(11, 16)} #${seriesSlot} ${first!.name}`
  })
}

async function everything(id: string) {
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
  const rows = await db.select().from(events).where(eq(events.seriesId, id)).orderBy(asc(events.id))
  return { series, rows }
}

async function save(id: string, fields: object) {
  const [row] = await db
    .select({ slots: eventSeries.slots })
    .from(eventSeries)
    .where(eq(eventSeries.id, id))
  return updateSeriesFor(OWNER, { id, expectedSlots: row!.slots, ...fields })
}

/** "Every <weekday>" from the session at `from` on `day`, to `to` on its day. */
async function everyWeekday(
  id: string,
  day: string,
  [from, to]: readonly [number, number],
  fields: object = {},
) {
  const { id: eventId } = await rowAt(id, day, from)
  return updateSeriesDayFor(OWNER, {
    eventId,
    startAt: at(day, to).toISOString(),
    endAt: at(day, to + LENGTH).toISOString(),
    ...fields,
  })
}

describe('two sessions of one day, each with its own edited plan', () => {
  it.each([
    ['a new title', { title: 'Core' }, NINE, SIX_PM],
    ['a new title and a new time', { title: 'Core', startMinutes: TEN }, TEN, SIX_PM],
    ['a new title of one time', { slots: [{ ...evening, title: 'Late' }] }, NINE, SIX_PM],
    ['a new time of the first', { startMinutes: TEN }, TEN, SIX_PM],
    [
      'a new time of the second',
      { slots: [{ ...evening, startMinutes: SEVEN_PM }] },
      NINE,
      SEVEN_PM,
    ],
    ['a new length', { durationMin: HOUR }, NINE, SIX_PM],
    [
      'a new time of both',
      { startMinutes: TEN, slots: [{ ...evening, startMinutes: SEVEN_PM }] },
      TEN,
      SEVEN_PM,
    ],
  ])('keep theirs through %s', async (_what, fields, first, second) => {
    const { id } = await bothEdited()

    expect(await save(id, fields)).toHaveProperty('data')

    const clock = (minutes: number): string => at(MON, minutes).toISOString().slice(11, 16)
    expect(await plans(id, MON)).toEqual([
      `${clock(first)} #0 ${MORNING_PLAN}`,
      `${clock(second)} #1 ${EVENING_PLAN}`,
    ])
    expect(await plans(id, WED)).toEqual([`${clock(first)} #0 Plank`, `${clock(second)} #1 Plank`])
  })

  it('keep theirs as the second goes before the first', async () => {
    const { id } = await bothEdited()

    const slots = [{ ...evening, startMinutes: SEVEN }]
    expect(await save(id, { slots })).toHaveProperty('data')

    expect(await plans(id, MON)).toEqual([`07:00 #1 ${EVENING_PLAN}`, `09:00 #0 ${MORNING_PLAN}`])
  })

  it('stay where they stand as the two times swap', async () => {
    const { id } = await bothEdited()

    const change = { startMinutes: SIX_PM, slots: [{ ...evening, startMinutes: NINE }] }
    expect(await save(id, change)).toHaveProperty('data')

    expect(await plans(id, MON)).toEqual([`09:00 #1 ${MORNING_PLAN}`, `18:00 #0 ${EVENING_PLAN}`])
  })

  it('keep theirs through "Every Monday" of one time', async () => {
    const { id } = await bothEdited()

    expect(await everyWeekday(id, NEXT_MON, [SIX_PM, SEVEN_PM])).toHaveProperty('data')
    expect(await plans(id, MON)).toEqual([`09:00 #0 ${MORNING_PLAN}`, `19:00 #1 ${EVENING_PLAN}`])

    expect(await everyWeekday(id, NEXT_MON, [NINE, TEN])).toHaveProperty('data')
    expect(await plans(id, MON)).toEqual([`10:00 #0 ${MORNING_PLAN}`, `19:00 #1 ${EVENING_PLAN}`])
    expect(await plans(id, WED)).toEqual(['09:00 #0 Plank', '18:00 #1 Plank'])
  })

  it('keep theirs through "Every Monday" when a session was moved by hand', async () => {
    const { id } = await bothEdited()
    const moved = await rowAt(id, WED, SIX_PM)
    await db
      .update(events)
      .set({ startAt: at(WED, SEVEN), endAt: at(WED, SEVEN + LENGTH) })
      .where(eq(events.id, moved.id))

    expect(await everyWeekday(id, NEXT_MON, [SIX_PM, SEVEN_PM])).toHaveProperty('data')

    expect(await plans(id, MON)).toEqual([`09:00 #0 ${MORNING_PLAN}`, `19:00 #1 ${EVENING_PLAN}`])
  })
})

describe('an edited plan of one time alone', () => {
  it('never goes to the other time of its day', async () => {
    const id = await seed()
    await writeByHand(id, MON, SIX_PM, EVENING_PLAN)

    const change = { startMinutes: SIX_PM, slots: [{ ...evening, startMinutes: SEVEN_PM }] }
    expect(await save(id, change)).toHaveProperty('data')

    // The session at 18:00 is the first time's from here on, and has its plan.
    expect(await plans(id, MON)).toEqual([`18:00 #0 ${EVENING_PLAN}`, '19:00 #1 Plank'])
  })

  it('is told from the plan its own time has on that weekday', async () => {
    const own = byHand('Evening plan')
    const marked = planOf({ ...item('plank', 'Evening plan'), edited: true }, BRIDGE)
    const id = await seed({
      dayVariants: [{ weekday: MONDAY, slot: 1, details: exercise(own) }],
    })
    // Marked, with no record of its own: the older layout, read against the series.
    const setPlan = async (minutes: number) => {
      const { id: eventId } = await rowAt(id, MON, minutes)
      await db
        .update(events)
        .set({ details: exercise(marked) })
        .where(eq(events.id, eventId))
      return eventId
    }
    await setPlan(SIX_PM)
    const first = await setPlan(NINE)

    const refused = await save(id, { weekdays: [WEDNESDAY] })

    expect(editedPlansOf(refused)?.map((session) => session.id)).toEqual([first])
  })
})

describe('an edited plan of a time that goes', () => {
  it('is named, with nothing written, and goes once the save agrees', async () => {
    const { id, second } = await bothEdited()
    const before = await everything(id)

    const refused = await save(id, { slots: [] })

    const startAt = at(MON, SIX_PM).toISOString()
    expect(refused).toEqual({
      error: EDITED_PLANS_ERROR,
      editedPlans: [{ id: second, title: 'Evening', date: MON, startAt }],
    })
    expect(await everything(id)).toEqual(before)

    expect(await save(id, { slots: [], replaceEditedPlans: [second] })).toHaveProperty('data')
    expect(await plans(id, MON)).toEqual([`09:00 #0 ${MORNING_PLAN}`])
  })

  it('is named though the other time of the day has no session', async () => {
    const { id, first, second } = await bothEdited()
    await db.delete(events).where(eq(events.id, first))
    const change = { startMinutes: TEN, slots: [] }

    const refused = await save(id, change)

    expect(editedPlansOf(refused)?.map((session) => session.id)).toEqual([second])
    expect(await save(id, { ...change, replaceEditedPlans: [second] })).toHaveProperty('data')
    expect(await plans(id, MON)).toEqual(['10:00 #0 Plank'])
  })

  it('names both sessions of a day that leaves the rule', async () => {
    const { id, first, second } = await bothEdited()
    const change = { weekdays: [WEDNESDAY] }

    const refused = await save(id, change)

    expect(editedPlansOf(refused)).toEqual([
      { id: first, title: TITLE, date: MON, startAt: at(MON, NINE).toISOString() },
      { id: second, title: 'Evening', date: MON, startAt: at(MON, SIX_PM).toISOString() },
    ])
    const short = await save(id, { ...change, replaceEditedPlans: [first] })
    expect(editedPlansOf(short)?.map((session) => session.id)).toEqual([first, second])
    const agreed = await save(id, { ...change, replaceEditedPlans: [first, second] })
    expect(agreed).toHaveProperty('data')
    expect(await plans(id, MON)).toEqual([])
  })

  it('is named by "Every Monday" past the end of the series, and by nothing else', async () => {
    const { id, second } = await bothEdited()
    await db
      .update(eventSeries)
      .set({ until: at(NEXT_MON, SEVEN_PM) })
      .where(eq(eventSeries.id, id))
    const moved = await writeByHand(id, NEXT_MON, SIX_PM, 'Goes')
    const to = [SIX_PM, SEVEN_PM + HOUR] as const

    const refused = await everyWeekday(id, NEXT_MON, to)

    expect(editedPlansOf(refused)?.map((session) => session.id)).toEqual([moved])
    const agreed = await everyWeekday(id, NEXT_MON, to, { replaceEditedPlans: [moved] })
    expect(agreed).toHaveProperty('data')
    expect(await plans(id, NEXT_MON)).toEqual(['09:00 #0 Plank'])
    expect(await plans(id, MON)).toEqual([`09:00 #0 ${MORNING_PLAN}`, `20:00 #1 ${EVENING_PLAN}`])
    expect(second).not.toBe(moved)
  })
})

describe('a session moved by hand onto a day of its own time', () => {
  /** Wednesday's evening session, moved to Monday; `edited` says which of the two has a plan. */
  async function twoEvenings(edited: 'moved' | 'standing') {
    const id = await seed()
    if (edited === 'standing') await writeByHand(id, MON, SIX_PM, EVENING_PLAN)
    else await writeByHand(id, WED, SIX_PM, EVENING_PLAN)
    const { id: moved } = await rowAt(id, WED, SIX_PM)
    const { id: standing } = await rowAt(id, MON, SIX_PM)
    await db
      .update(events)
      .set({ startAt: at(MON, SEVEN), endAt: at(MON, SEVEN + LENGTH) })
      .where(eq(events.id, moved))
    return { id, moved, standing }
  }

  it.each([1, 2, 3, 4])('leaves the time to the one that stands there (%i)', async () => {
    const { id } = await twoEvenings('standing')

    expect(await save(id, { slots: [{ ...evening, startMinutes: SEVEN_PM }] })).toHaveProperty(
      'data',
    )

    expect(await plans(id, MON)).toEqual(['09:00 #0 Plank', `19:00 #1 ${EVENING_PLAN}`])
  })

  it.each([1, 2, 3, 4])('is named when its own plan would go (%i)', async () => {
    const { id, moved } = await twoEvenings('moved')
    const change = { slots: [{ ...evening, startMinutes: SEVEN_PM }] }

    const refused = await save(id, change)

    expect(editedPlansOf(refused)?.map((session) => session.id)).toEqual([moved])
    const agreed = await save(id, { ...change, replaceEditedPlans: [moved] })
    expect(agreed).toHaveProperty('data')
    expect(await plans(id, MON)).toEqual(['09:00 #0 Plank', '19:00 #1 Plank'])
  })
})

describe('an edited plan and a title another session of the day has', () => {
  it('goes along, as strict as that session, and leaves the other its own', async () => {
    const { id } = await bothEdited()
    const strict = await rowAt(id, MON, SIX_PM)
    await db
      .update(events)
      .set({
        visibility: 'private',
        details: strict.details.map((block) => ({ ...block, shared: false })),
      })
      .where(eq(events.id, strict.id))

    const change = { title: evening.title, startMinutes: TEN }
    expect(await save(id, change)).toHaveProperty('data')

    expect(await plans(id, MON)).toEqual([`10:00 #0 ${MORNING_PLAN}`, `18:00 #1 ${EVENING_PLAN}`])
    const levels = (await dayRows(id, MON)).map(({ title, visibility, details }) => [
      title,
      visibility,
      details.map(({ shared }) => shared),
    ])
    expect(levels).toEqual([
      ['Evening', 'private', [false]],
      ['Evening', 'private', [false]],
    ])
    const [open] = await dayRows(id, WED)
    expect([open!.title, open!.visibility]).toEqual(['Evening', 'friends'])
  })

  it('goes along when a stricter session is moved to the day meanwhile, or nothing is written', async () => {
    const { id } = await bothEdited()
    const { id: strict } = await rowAt(id, WED, SIX_PM)
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, strict))
    const ran = justBefore(SERIES_UPDATE, () =>
      db
        .update(events)
        .set({ startAt: at(MON, SEVEN), endAt: at(MON, SEVEN + LENGTH) })
        .where(eq(events.id, strict)),
    )

    const answer = await save(id, { title: evening.title, startMinutes: TEN })

    expect(ran()).toBe(true)
    expect(answer).toEqual({ error: SERIES_CHANGED })
    expect((await everything(id)).series!.title).toBe(TITLE)
    expect(await plans(id, MON)).toEqual([
      '07:00 #1 Plank',
      `09:00 #0 ${MORNING_PLAN}`,
      `18:00 #1 ${EVENING_PLAN}`,
    ])
  })
})

describe('"Every <weekday>" past the stored mark, for a session with its own plan', () => {
  /** Monday's morning session past a mark at noon: the evening ones are owed there. */
  async function pastTheMark(own: boolean) {
    const id = await seed()
    const mark = at(NEXT_MON, 12 * HOUR)
    await db.delete(events).where(and(eq(events.seriesId, id), gt(events.startAt, mark)))
    await db.update(eventSeries).set({ generatedThrough: mark }).where(eq(eventSeries.id, id))
    if (own) await writeByHand(id, NEXT_MON, NINE, MORNING_PLAN)
    return { id, mark }
  }

  it('makes the session, and every other one the day is owed, once', async () => {
    const { id } = await pastTheMark(true)

    expect(await everyWeekday(id, MON, [NINE, ONE_PM])).toHaveProperty('data')

    expect(await plans(id, NEXT_MON)).toEqual([`13:00 #0 ${MORNING_PLAN}`, '18:00 #1 Plank'])
    await generateEvents(OWNER)
    expect(await plans(id, NEXT_MON)).toEqual([`13:00 #0 ${MORNING_PLAN}`, '18:00 #1 Plank'])
    expect(await plans(id, '2027-03-15')).toEqual(['13:00 #0 Plank', '18:00 #1 Plank'])
  })

  it('makes no session there when none has a plan of its own', async () => {
    const { id, mark } = await pastTheMark(false)

    expect(await everyWeekday(id, MON, [NINE, ONE_PM])).toHaveProperty('data')

    expect(await plans(id, NEXT_MON)).toEqual([])
    expect((await everything(id)).series!.generatedThrough).toEqual(mark)
    await generateEvents(OWNER)
    expect(await plans(id, NEXT_MON)).toEqual(['13:00 #0 Plank', '18:00 #1 Plank'])
  })

  it('leaves the other time alone when its session is there already', async () => {
    const { id } = await pastTheMark(true)
    const [kept] = await db
      .insert(events)
      .values({
        userId: OWNER,
        seriesId: id,
        seriesSlot: 1,
        title: 'Evening',
        startAt: at(NEXT_MON, SIX_PM),
        endAt: at(NEXT_MON, SIX_PM + LENGTH),
        details: exercise(SERIES_PLAN),
      })
      .returning({ id: events.id })

    expect(await everyWeekday(id, MON, [NINE, ONE_PM])).toHaveProperty('data')

    expect((await dayRows(id, NEXT_MON)).map((row) => row.id)).toContain(kept!.id)
    expect(await plans(id, NEXT_MON)).toEqual([`13:00 #0 ${MORNING_PLAN}`, '18:00 #1 Plank'])
  })

  it('makes no second session where a kept one of the import stands', async () => {
    const { id } = await pastTheMark(true)
    const calendarId = 'work@example.test'
    await db
      .insert(googleImportCalendars)
      .values({ userId: OWNER, calendarId, summary: 'Work', accessRole: 'owner' })
    // Outside the series, at the evening time: moved there from the next day.
    const [kept] = await db
      .insert(events)
      .values({
        userId: OWNER,
        title: 'Evening',
        startAt: at(NEXT_MON, SIX_PM),
        endAt: at(NEXT_MON, SIX_PM + LENGTH),
      })
      .returning({ id: events.id })
    const link = {
      userId: OWNER,
      calendarId,
      etag: '"1"',
      state: 'detached' as const,
      icalUid: 'u',
    }
    await db.insert(googleEventLinks).values([
      { ...link, googleEventId: 'master', kind: 'series', seriesId: id, releasedAt: SUNDAY },
      {
        ...link,
        googleEventId: 'instance',
        kind: 'instance',
        eventId: kept!.id,
        recurringEventId: 'master',
        originalStartAt: at('2027-03-09', SIX_PM),
      },
    ])

    expect(await everyWeekday(id, MON, [NINE, ONE_PM])).toHaveProperty('data')

    expect(await plans(id, NEXT_MON)).toEqual([`13:00 #0 ${MORNING_PLAN}`])
    await generateEvents(OWNER)
    expect(await plans(id, NEXT_MON)).toEqual([`13:00 #0 ${MORNING_PLAN}`])
  })

  it('holds the sessions it makes there to the sharing of a title they have too', async () => {
    const { id } = await pastTheMark(true)
    await db
      .update(events)
      .set({ title: 'Evening', visibility: 'private' })
      .where(eq(events.id, (await rowAt(id, NEXT_MON, NINE)).id))

    expect(await everyWeekday(id, MON, [NINE, ONE_PM])).toHaveProperty('data')

    const late = (await dayRows(id, NEXT_MON)).find(({ seriesSlot }) => seriesSlot === 1)
    expect(late!.visibility).toBe('private')
  })
})

describe('a mark years out, with several times a day', () => {
  const EXTRA = [11, 12, 14, 15, 18].map((hour, index) => ({
    slot: index + 1,
    startMinutes: hour * HOUR,
    durationMin: LENGTH,
  }))
  const YEARS_OUT_DAYS = 1100
  /** What a statement binds at most, in Postgres' own protocol. */
  const PROTOCOL_PARAMS = 65_535

  it('is rebuilt whole, no statement near what one can bind', { timeout: 120_000 }, async () => {
    const id = await seed({ weekdays: [0, 1, 2, 3, 4, 5, 6], slots: EXTRA })
    await writeByHand(id, MON, NINE, MORNING_PLAN)
    const mark = new Date(+SUNDAY + YEARS_OUT_DAYS * DAY_MS)
    await db.update(eventSeries).set({ generatedThrough: mark }).where(eq(eventSeries.id, id))
    const sent: number[] = []
    const send = globalThis.fetch
    globalThis.fetch = (input, init) => {
      const body = JSON.parse(String(init?.body)) as { queries?: { params?: unknown[] }[] }
      for (const { params } of body.queries ?? []) sent.push(params?.length ?? 0)
      return send(input, init)
    }

    // A time moved by hand to another weekday: the save plans the time on every day.
    const { id: moved } = await rowAt(id, WED, NINE)
    await db
      .update(events)
      .set({ startAt: at('2027-03-04', SEVEN), endAt: at('2027-03-04', SEVEN + LENGTH) })
      .where(eq(events.id, moved))
    expect(await everyWeekday(id, NEXT_MON, [NINE, TEN])).toHaveProperty('data')

    expect(await plans(id, MON)).toContain(`10:00 #0 ${MORNING_PLAN}`)
    expect(Math.max(...sent)).toBeGreaterThan(10_000)
    expect(Math.max(...sent)).toBeLessThan(PROTOCOL_PARAMS / 2)
  })
})
