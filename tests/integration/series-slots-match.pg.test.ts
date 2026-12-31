import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Which stored session belongs to which time when a save changes the times of a
// series with several a day (cybond-specs#58, docs/agents/series-and-habits.md,
// "Pairing"), against a real Postgres: the save, then the rows, their sharing
// and the reminder sender's own claim. Only `next/cache` and `server-only` are
// mocked, and the clock stands still.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))

import { and, asc, eq } from 'drizzle-orm'
import { db } from '@/db'
import { calendarPrefs, checkIns, events, eventSeries, pushSubscriptions, users } from '@/db/schema'
import { fixedSessionInTheWay, SERIES_TIMES_CHANGED } from '@/lib/refusals'
import { createSeriesFor, updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { claimDueReminders } from '@/server/cron/reminder-claims'
import { resetDatabase } from '../e2e/support/database'
import { justBefore, restoreFetch } from './support/race'

const OWNER = '58100000-0000-4000-8000-000000000058'
const MONDAY = 1
const WEDNESDAY = 3
const HOUR = 60
const EIGHT_AM = 8 * HOUR
const NINE = 9 * HOUR
const SIX_PM = 18 * HOUR
const SEVEN_PM = 19 * HOUR
const LENGTH = 30
const LEAD = 60
/** A Sunday: the first Monday and Wednesday are the next days. */
const SUNDAY = new Date('2027-02-28T12:00:00Z')
const MON = '2027-03-01'
const WED = '2027-03-03'
const REMINDED_AT = new Date(`${MON}T08:30:00Z`)
const NOON = new Date(`${MON}T12:00:00Z`)

const morning = { startMinutes: NINE, durationMin: LENGTH }
const evening = { slot: 1, startMinutes: SIX_PM, durationMin: LENGTH, title: 'Evening' }

function at(day: string, minutes: number): Date {
  return new Date(Date.parse(`${day}T00:00:00Z`) + minutes * 60_000)
}

beforeAll(async () => {
  await resetDatabase()
})

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: SUNDAY })
  await db.delete(users)
  await db
    .insert(users)
    .values({ id: OWNER, email: 'pg-581@example.test', name: 'Owner', timezone: 'UTC' })
  await db.insert(calendarPrefs).values({ userId: OWNER, remindersEnabled: true })
  await db
    .insert(pushSubscriptions)
    .values({ userId: OWNER, endpoint: 'https://push.test/581', p256dh: 'p', auth: 'a' })
})

afterEach(() => {
  vi.useRealTimers()
  restoreFetch()
})

/** Mondays and Wednesdays at 09:00 and 18:00, shared with friends, reminded an hour before. */
async function seed(slots: object[] = [evening], fields: object = {}): Promise<string> {
  const created = await createSeriesFor(OWNER, {
    title: 'Stretch',
    freq: 'weekly',
    weekdays: [MONDAY, WEDNESDAY],
    ...morning,
    timeZone: 'UTC',
    remindMinutesBefore: LEAD,
    visibility: 'friends',
    slots,
    ...fields,
  })
  if (!('data' in created)) throw new Error('the series was not created')
  return created.data.id
}

/** A save that opens the series opens its upcoming sessions too. */
const SHARE_TOO = { upcomingSharing: 'share' }

async function save(id: string, fields: object): Promise<unknown> {
  const [row] = await db
    .select({ slots: eventSeries.slots })
    .from(eventSeries)
    .where(eq(eventSeries.id, id))
  const result = await updateSeriesFor(OWNER, { id, expectedSlots: row!.slots, ...fields })
  return 'error' in result ? result.error : null
}

async function dayRows(id: string, day: string) {
  const rows = await db
    .select()
    .from(events)
    .where(and(eq(events.seriesId, id), eq(events.userId, OWNER)))
    .orderBy(asc(events.startAt), asc(events.seriesSlot))
  return rows.filter(({ startAt }) => startAt!.toISOString().startsWith(day))
}

/** The day's sessions as "HH:MM #slot title level". */
async function day(id: string, key: string): Promise<string[]> {
  return (await dayRows(id, key)).map(
    ({ startAt, seriesSlot, title, visibility }) =>
      `${startAt!.toISOString().slice(11, 16)} #${seriesSlot} ${title} ${visibility}`,
  )
}

async function rowAt(id: string, key: string, minutes: number) {
  return (await dayRows(id, key)).find(({ startAt }) => +startAt! === +at(key, minutes))!
}

async function setRow(id: string, key: string, minutes: number, set: object): Promise<string> {
  const row = await rowAt(id, key, minutes)
  await db.update(events).set(set).where(eq(events.id, row.id))
  return row.id
}

const swapped = {
  startMinutes: SIX_PM,
  slots: [{ ...evening, startMinutes: NINE }],
}

describe('a reminder already sent', () => {
  it.each([
    ['the two times swap', swapped],
    [
      'the evening leaves Monday and a new time takes its start',
      {
        startMinutes: SEVEN_PM,
        slots: [
          { ...evening, weekdays: [WEDNESDAY] },
          { slot: 2, startMinutes: NINE, durationMin: LENGTH, weekdays: [MONDAY] },
        ],
      },
    ],
  ])('is not sent again when %s', async (_what, fields) => {
    const id = await seed()
    vi.setSystemTime(REMINDED_AT)
    const [sent, ...more] = await claimDueReminders(REMINDED_AT)
    expect(sent?.startAt).toEqual(at(MON, NINE))
    expect(more).toEqual([])

    expect(await save(id, fields)).toBeNull()

    const nine = (await dayRows(id, MON)).filter(({ startAt }) => +startAt! === +at(MON, NINE))
    expect(nine.map((row) => row.id)).toEqual([sent!.id])
    expect(await claimDueReminders(new Date(+REMINDED_AT + 60_000))).toEqual([])
  })

  it('is not sent again when the evening leaves Monday for a new time at its start', async () => {
    const id = await seed()
    const now = at(MON, SIX_PM - LENGTH)
    vi.setSystemTime(now)
    expect(await claimDueReminders(now)).toHaveLength(1)

    const late = { slot: 2, startMinutes: SIX_PM, durationMin: LENGTH, weekdays: [MONDAY] }
    expect(await save(id, { slots: [{ ...evening, weekdays: [WEDNESDAY] }, late] })).toBeNull()

    expect(await day(id, MON)).toEqual(['09:00 #0 Stretch friends', '18:00 #2 Stretch friends'])
    expect(await claimDueReminders(new Date(+now + 60_000))).toEqual([])
  })
})

describe('sharing a person made stricter', () => {
  it('passes from a session whose time leaves the day to the time added there', async () => {
    const id = await seed()
    await setRow(id, MON, SIX_PM, { visibility: 'private' })

    const later = { slot: 2, startMinutes: SEVEN_PM, durationMin: LENGTH, weekdays: [MONDAY] }
    expect(await save(id, { slots: [{ ...evening, weekdays: [WEDNESDAY] }, later] })).toBeNull()

    expect(await day(id, MON)).toEqual(['09:00 #0 Stretch friends', '19:00 #2 Stretch private'])
    expect(await day(id, WED)).toEqual(['09:00 #0 Stretch friends', '18:00 #1 Evening friends'])
  })

  it('passes from a session whose time an earlier save removed', async () => {
    const id = await seed()
    const left = await setRow(id, MON, SIX_PM, { fixed: true, visibility: 'private' })
    expect(await save(id, { slots: [] })).toBeNull()
    await db.update(events).set({ fixed: false }).where(eq(events.id, left))

    expect(await save(id, { slots: [{ ...evening, startMinutes: SEVEN_PM }] })).toBeNull()

    expect(await day(id, MON)).toEqual(['09:00 #0 Stretch friends', '19:00 #2 Evening private'])
  })

  it('passes from a removed time’s session to the moved time that has it', async () => {
    const id = await seed()
    await setRow(id, MON, SIX_PM, { visibility: 'private' })
    vi.setSystemTime(Date.parse(`${MON}T09:30:00Z`))

    expect(await save(id, { startMinutes: NINE + HOUR, slots: [] })).toBeNull()

    expect(await day(id, MON)).toEqual(['09:00 #0 Stretch friends', '10:00 #0 Stretch private'])
    expect(await day(id, WED)).toEqual(['10:00 #0 Stretch friends'])
  })

  it('is refused while the morning that would give up its time is Fixed', async () => {
    const id = await seed()
    await setRow(id, MON, NINE, { fixed: true })
    await setRow(id, MON, SIX_PM, { visibility: 'private' })
    const before = [await day(id, MON), await day(id, WED)]

    expect(await save(id, { startMinutes: NINE + HOUR, slots: [] })).toBe(
      fixedSessionInTheWay('Mon, Mar 1, 9:00 AM'),
    )

    expect([await day(id, MON), await day(id, WED)]).toEqual(before)
  })

  it('is not refused once that Fixed morning has begun today', async () => {
    const id = await seed()
    await setRow(id, MON, NINE, { fixed: true })
    vi.setSystemTime(Date.parse(`${MON}T09:30:00Z`))

    expect(await save(id, { startMinutes: NINE + HOUR, slots: [] })).toBeNull()

    expect(await day(id, MON)).toEqual(['09:00 #0 Stretch friends', '10:00 #0 Stretch friends'])
  })

  it('holds for the title and for the start when two times swap', async () => {
    const id = await seed()
    await setRow(id, MON, SIX_PM, { visibility: 'private' })

    expect(await save(id, swapped)).toBeNull()

    expect(await day(id, MON)).toEqual(['09:00 #1 Evening private', '18:00 #0 Stretch private'])
    expect(await day(id, WED)).toEqual(['09:00 #1 Evening friends', '18:00 #0 Stretch friends'])
  })
})

describe('two times that exchange titles and keep their starts', () => {
  it.each([
    [
      'the series’ own and an extra time’s',
      [evening],
      { title: 'Evening', slots: [{ ...evening, title: 'Stretch' }] },
    ],
    [
      'two extra times’',
      [evening, { slot: 2, startMinutes: SEVEN_PM, durationMin: LENGTH, title: 'Late' }],
      {
        slots: [
          { ...evening, title: 'Late' },
          { slot: 2, startMinutes: SEVEN_PM, durationMin: LENGTH, title: 'Evening' },
        ],
      },
    ],
  ])('keeps each session no looser: %s', async (_what, slots, fields) => {
    const id = await seed(slots)
    await setRow(id, MON, SIX_PM, { visibility: 'private' })
    const before = await day(id, MON)

    expect(await save(id, fields)).toBeNull()

    const after = await dayRows(id, MON)
    const hidden = before.find((line) => line.endsWith('private'))!.split(' ')[2]
    expect(after.find(({ title }) => title === hidden)?.visibility).toBe('private')
    expect(after.find(({ startAt }) => +startAt! === +at(MON, SIX_PM))?.visibility).toBe('private')
    expect((await dayRows(id, WED)).map(({ visibility }) => visibility)).not.toContain('private')
  })
})

describe('a Fixed series whose two times exchange titles', () => {
  it('takes the save and keeps each session no looser', async () => {
    const id = await seed()
    expect(await save(id, { fixed: true })).toBeNull()
    await setRow(id, MON, SIX_PM, { visibility: 'private' })

    const swapped = { title: 'Evening', slots: [{ ...evening, title: 'Stretch' }] }
    expect(await save(id, swapped)).toBeNull()

    expect(await day(id, MON)).toEqual(['09:00 #0 Evening private', '18:00 #1 Stretch private'])
  })
})

describe('a title that passes to another time', () => {
  const run = { slot: 1, startMinutes: NINE, durationMin: LENGTH, title: 'Run' }
  const read = { slot: 2, startMinutes: SIX_PM, durationMin: LENGTH, title: 'Read' }
  const late = { slot: 3, startMinutes: 21 * HOUR, durationMin: LENGTH, title: 'Late' }

  /** 08:00 Stretch, 09:00 Run, 18:00 Read and 21:00 Late, Monday's Read stricter by hand. */
  async function fourTimes(set: object = { visibility: 'private' }): Promise<string> {
    const id = await seed([run, read, late], { startMinutes: EIGHT_AM })
    await setRow(id, MON, SIX_PM, set)
    return id
  }

  const exchanged = [
    { ...run, title: 'Read' },
    { ...read, title: 'Run' },
  ] as const

  it.each([
    ['alone', { slots: [...exchanged, late] }],
    ['and a third moves', { slots: [...exchanged, { ...late, startMinutes: 22 * HOUR }] }],
    [
      'and the one that had it moves',
      { slots: [exchanged[0], { ...exchanged[1], startMinutes: SEVEN_PM }, late] },
    ],
    [
      'and one length changes',
      { slots: [...exchanged, { ...late, durationMin: LENGTH + LENGTH }] },
    ],
    ['and the series’ own start moves', { startMinutes: 7 * HOUR, slots: [...exchanged, late] }],
    ['from a time the save removes', { slots: [exchanged[0], late] }],
    [
      'from a time that takes a third name',
      { slots: [exchanged[0], { ...read, title: 'Walk' }, late] },
    ],
    ['while the other keeps it too', { slots: [exchanged[0], read, late] }],
  ])('brings its stricter sharing along: %s', async (_what, fields) => {
    const id = await fourTimes()

    expect(await save(id, fields)).toBeNull()

    expect(await day(id, MON)).toContain('09:00 #1 Read private')
    expect(await day(id, WED)).toContain('09:00 #1 Read friends')
    expect((await day(id, WED)).filter((line) => line.endsWith('private'))).toEqual([])
  })

  it('brings each share switched off by hand along, and no other', async () => {
    const details = ['kept', 'off'].map((id) => ({ id, kind: 'note', text: id, shared: true }))
    const shared = { details, locationVisible: true, descriptionVisible: true }
    const id = await seed([run, read, late], { startMinutes: EIGHT_AM, ...shared })
    await setRow(id, MON, SIX_PM, {
      locationVisible: false,
      details: [details[0], { ...details[1], shared: false }],
    })

    expect(await save(id, { slots: [...exchanged, late] })).toBeNull()

    const [taken] = (await dayRows(id, MON)).filter(({ title }) => title === 'Read')
    expect(taken).toMatchObject({
      seriesSlot: 1,
      visibility: 'friends',
      locationVisible: false,
      descriptionVisible: true,
      details: [
        { id: 'kept', shared: true },
        { id: 'off', shared: false },
      ],
    })
    const [other] = (await dayRows(id, MON)).filter(({ seriesSlot }) => seriesSlot === 3)
    expect(other).toMatchObject({ locationVisible: true, details })
  })

  it.each([
    ['one that passes it on is Fixed', [NINE]],
    ['both are Fixed', [NINE, SIX_PM]],
  ])('reaches a session that stays: %s', async (_what, starts) => {
    const id = await seed()
    for (const start of starts) await setRow(id, MON, start, { fixed: true })
    await setRow(id, MON, SIX_PM, { visibility: 'private' })

    const titles = { title: 'Evening', slots: [{ ...evening, title: 'Stretch' }] }
    expect(await save(id, titles)).toBeNull()

    expect(await day(id, MON)).toEqual(['09:00 #0 Evening private', '18:00 #1 Stretch private'])
    expect(await day(id, WED)).toEqual(['09:00 #0 Evening friends', '18:00 #1 Stretch friends'])
  })

  it.each([
    ['“All in series”', (eventId: string) => ({ eventId, fields: { title: 'Read' } })],
    ['“Every Monday”', (eventId: string) => ({ eventId, title: 'Read' })],
  ])('goes with a rename of %s', async (which, input) => {
    const id = await fourTimes()
    const { id: eventId } = await rowAt(id, MON, NINE)
    const edit = which === '“Every Monday”' ? updateSeriesDayFor : updateSeriesOccurrencesFor

    expect(await edit(OWNER, input(eventId))).toHaveProperty('data')

    expect(await day(id, MON)).toContain('09:00 #1 Read private')
    expect((await day(id, WED)).filter((line) => line.endsWith('private'))).toEqual([])
  })

  it.each([
    ['the whole series', (id: string) => save(id, { title: 'Evening' }), NINE],
    [
      'the whole series, whose start moves too',
      (id: string) => save(id, { title: 'Evening', startMinutes: NINE + HOUR }),
      NINE + HOUR,
    ],
    [
      '“All in series”',
      (_: string, eventId: string) =>
        updateSeriesOccurrencesFor(OWNER, { eventId, fields: { title: 'Evening' } }),
      NINE,
    ],
    [
      '“Every Monday”',
      (_: string, eventId: string) => updateSeriesDayFor(OWNER, { eventId, title: 'Evening' }),
      NINE,
    ],
  ])('counts a session left of a removed time: a rename of %s', async (_what, rename, start) => {
    const id = await seed()
    await setRow(id, MON, SIX_PM, { fixed: true, visibility: 'private' })
    expect(await save(id, { slots: [] })).toBeNull()

    await rename(id, (await rowAt(id, MON, NINE)).id)

    expect(await day(id, MON)).toEqual([
      `${at(MON, start).toISOString().slice(11, 16)} #0 Evening private`,
      '18:00 #1 Evening private',
    ])
    expect((await day(id, WED)).filter((line) => line.endsWith('private'))).toEqual([])
  })

  it('reaches a session made anew beside one of its time that had the title', async () => {
    const id = await fourTimes()
    const kept = await setRow(id, WED, EIGHT_AM, { title: 'Read' })
    await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId: kept, occurredAt: SUNDAY, results: [] })
    await setRow(id, WED, SIX_PM, { visibility: 'private' })

    // Late's session goes, so the kept one gives its time up.
    const slots = [run, { ...read, title: 'Walk' }]
    expect(await save(id, { title: 'Read', startMinutes: NINE + HOUR, slots })).toBeNull()

    expect(await day(id, WED)).toEqual([
      '08:00 #0 Read friends',
      '09:00 #1 Run private',
      '10:00 #0 Read private',
      '18:00 #2 Walk private',
    ])
  })

  it('leaves the sessions it renames where they are, and brings none back', async () => {
    const id = await fourTimes()
    const moved = await setRow(id, MON, NINE, { startAt: at(MON, NINE + HOUR) })
    await db.delete(events).where(eq(events.id, (await rowAt(id, WED, SIX_PM)).id))
    const ids = async (key: string) => (await dayRows(id, key)).map((row) => row.id)
    const before = [await ids(MON), await ids(WED)]

    expect(await save(id, { slots: [...exchanged, late] })).toBeNull()

    expect([await ids(MON), await ids(WED)]).toEqual(before)
    expect((await rowAt(id, MON, NINE + HOUR)).id).toBe(moved)
    expect(await day(id, MON)).toContain('10:00 #1 Read private')
  })

  it('keeps the level its title had that day in a save that opens the series', async () => {
    const id = await fourTimes()

    expect(
      await save(id, { visibility: 'public', ...SHARE_TOO, slots: [...exchanged, late] }),
    ).toBeNull()

    expect(await day(id, MON)).toContain('09:00 #1 Read private')
    expect(await day(id, WED)).toEqual([
      '08:00 #0 Stretch public',
      '09:00 #1 Read friends',
      '18:00 #2 Run friends',
      '21:00 #3 Late public',
    ])
  })
})

describe('a series back to one time a day, two of its sessions on one day', () => {
  it.each([
    ['the whole series', (id: string) => save(id, { title: 'Therapy' })],
    [
      '“All in series”',
      (_: string, eventId: string) =>
        updateSeriesOccurrencesFor(OWNER, { eventId, fields: { title: 'Therapy' } }),
    ],
    [
      '“Every Monday”',
      (_: string, eventId: string) => updateSeriesDayFor(OWNER, { eventId, title: 'Therapy' }),
    ],
  ])('takes the sharing its new title had that day: a rename of %s', async (_what, rename) => {
    const run = { ...evening, title: 'Run' }
    const id = await seed([run], { title: 'Therapy', startMinutes: EIGHT_AM })
    await setRow(id, MON, EIGHT_AM, { visibility: 'private' })
    const { id: eventId } = await rowAt(id, MON, SIX_PM)
    await db.update(events).set({ fixed: true }).where(eq(events.id, eventId))
    vi.setSystemTime(NOON)
    expect(await save(id, { title: 'Run', startMinutes: SIX_PM, slots: [] })).toBeNull()
    expect(await day(id, MON)).toEqual(['08:00 #0 Therapy private', '18:00 #0 Run friends'])

    await rename(id, eventId)

    expect(await day(id, MON)).toEqual(['08:00 #0 Therapy private', '18:00 #0 Therapy private'])
    expect((await day(id, WED)).filter((line) => line.endsWith('private'))).toEqual([])
  })
})

describe('a save that opens a series', () => {
  const therapy = { ...evening, title: 'Therapy' }
  const closed = { title: 'Run', visibility: 'private' }

  it('leaves a session as strict as the ones that had its new title', async () => {
    const id = await seed([therapy], closed)
    await setRow(id, MON, SIX_PM, { fixed: true })

    const titles = { title: 'Therapy', slots: [{ ...therapy, title: 'Run' }] }
    expect(await save(id, { visibility: 'friends', ...SHARE_TOO, ...titles })).toBeNull()

    expect(await day(id, MON)).toEqual(['09:00 #0 Therapy private', '18:00 #1 Run private'])
  })

  it.each([
    ['keeps its titles', {}, 'Run', 'Therapy'],
    ['takes a title no session had', { title: 'Walk' }, 'Walk', 'Therapy'],
  ])('opens each session when it %s', async (_what, fields, first, second) => {
    const id = await seed([therapy], closed)

    expect(await save(id, { visibility: 'friends', ...SHARE_TOO, ...fields })).toBeNull()

    for (const key of [MON, WED]) {
      expect(await day(id, key)).toEqual([
        `09:00 #0 ${first} friends`,
        `18:00 #1 ${second} friends`,
      ])
    }
  })
})

describe('a series of one time a day', () => {
  it('keeps each session’s own sharing through a rename, but for a stricter one of the title', async () => {
    const id = await seed([])
    await setRow(id, MON, NINE, { visibility: 'private' })
    // Moved here by hand under the name the series takes next.
    const other = { title: 'Walk', startAt: at(MON, SIX_PM), visibility: 'busy' }
    await setRow(id, WED, NINE, other)
    const next = '2027-03-08'
    await setRow(id, next, NINE, { startAt: at(WED, NINE + HOUR) })
    await setRow(id, '2027-03-10', NINE, {
      title: 'Walk',
      visibility: 'private',
      startAt: at(WED, SIX_PM),
    })

    expect(await save(id, { title: 'Walk' })).toBeNull()

    expect(await day(id, MON)).toEqual(['09:00 #0 Walk private', '18:00 #0 Walk busy'])
    expect(await day(id, WED)).toEqual(['10:00 #0 Walk private', '18:00 #0 Walk private'])
  })
})

describe('a stricter session that moves while the save is on its way', () => {
  /** Saves `fields` while Wednesday's private evening lands on Monday at `minutes`. */
  async function raced(fields: object, minutes: number) {
    const id = await seed()
    const moving = await setRow(id, WED, SIX_PM, { visibility: 'private' })
    await db.delete(events).where(eq(events.startAt, at(MON, SIX_PM)))
    const ran = justBefore('update "event_series"', () =>
      db
        .update(events)
        .set({ startAt: at(MON, minutes), endAt: at(MON, minutes + LENGTH) })
        .where(eq(events.id, moving)),
    )
    const answer = await save(id, fields)
    expect(ran()).toBe(true)
    return { id, answer }
  }

  it.each([
    ['its time removed by the save', { startMinutes: SEVEN_PM, slots: [] }, SIX_PM],
    [
      'its time no longer on that day',
      { startMinutes: SEVEN_PM, slots: [{ ...evening, weekdays: [WEDNESDAY] }] },
      SIX_PM,
    ],
    [
      'onto the start planned for another time',
      { startMinutes: SEVEN_PM, slots: [evening] },
      SEVEN_PM,
    ],
  ])('refuses the save: %s', async (_what, fields, minutes) => {
    const { id, answer } = await raced(fields, minutes)

    expect(answer).toBe(SERIES_TIMES_CHANGED)
    const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, id))
    expect(series).toMatchObject({ startMinutes: NINE, slots: [evening] })
    expect((await day(id, MON))[0]).toBe('09:00 #0 Stretch friends')
  })
})

describe('sessions a save cannot delete', () => {
  it('lets each that has begun give its time up, so both moved times are made', async () => {
    const times = [EIGHT_AM, NINE, SIX_PM, SEVEN_PM].map((startMinutes, slot) => ({
      slot,
      startMinutes,
      durationMin: LENGTH,
    }))
    const id = await seed(times.slice(1), { startMinutes: EIGHT_AM })
    vi.setSystemTime(NOON)

    const slots = [{ ...times[1]!, startMinutes: 21 * HOUR }]
    expect(await save(id, { startMinutes: 20 * HOUR, slots })).toBeNull()

    expect(await day(id, MON)).toEqual([
      '08:00 #0 Stretch friends',
      '09:00 #1 Stretch friends',
      '20:00 #0 Stretch friends',
      '21:00 #1 Stretch friends',
    ])
  })

  it('leaves this evening’s session when the times swap after the morning', async () => {
    const id = await seed()
    vi.setSystemTime(NOON)
    expect(await save(id, swapped)).toBeNull()
    expect(await day(id, MON)).toEqual(['09:00 #1 Stretch friends', '18:00 #0 Stretch friends'])
  })

  it('leaves this evening’s session when the evening goes and the series moves to it', async () => {
    const id = await seed()
    vi.setSystemTime(NOON)
    expect(await save(id, { startMinutes: SIX_PM, slots: [] })).toBeNull()
    expect(await day(id, MON)).toEqual(['09:00 #0 Stretch friends', '18:00 #0 Stretch friends'])
  })

  it.each([
    ['morning', NINE, '09:00 #1 Stretch friends', '18:00 #0 Stretch friends'],
    ['evening', SIX_PM, '09:00 #1 Evening friends', '18:00 #0 Evening friends'],
  ])('keeps both sessions of a swap when the %s is Fixed', async (_which, start, first, second) => {
    const id = await seed()
    const fixed = await setRow(id, MON, start, { fixed: true })
    expect(await save(id, swapped)).toBeNull()
    expect(await day(id, MON)).toEqual([first, second])
    expect((await dayRows(id, MON)).find((row) => row.id === fixed)).toMatchObject({
      startAt: at(MON, start),
      fixed: true,
    })
  })

  it('makes no third session when the times move up after a Fixed morning', async () => {
    const id = await seed()
    const fixed = await setRow(id, MON, NINE, { fixed: true })
    const late = { ...evening, startMinutes: 21 * HOUR }
    expect(await save(id, { startMinutes: SIX_PM, slots: [late] })).toBeNull()
    expect(await day(id, MON)).toEqual(['09:00 #1 Stretch friends', '18:00 #0 Stretch friends'])
    expect((await rowAt(id, MON, NINE)).id).toBe(fixed)
    expect(await day(id, WED)).toEqual(['18:00 #0 Stretch friends', '21:00 #1 Evening friends'])
  })

  it('makes no third session when the times move up after a morning already begun', async () => {
    const id = await seed()
    const { id: begun } = await rowAt(id, MON, NINE)
    vi.setSystemTime(NOON)
    const late = { ...evening, startMinutes: 21 * HOUR }
    expect(await save(id, { startMinutes: SIX_PM, slots: [late] })).toBeNull()
    expect(await day(id, MON)).toEqual(['09:00 #1 Stretch friends', '18:00 #0 Stretch friends'])
    expect((await rowAt(id, MON, NINE)).id).toBe(begun)
    expect(await day(id, WED)).toEqual(['18:00 #0 Stretch friends', '21:00 #1 Evening friends'])
  })

  it('lets a Fixed session stand for a time left free by one that stays', async () => {
    const id = await seed()
    const { id: eventId } = await rowAt(id, MON, NINE)
    await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId, occurredAt: new Date(), results: [] })
    const late = 21 * HOUR
    expect(await save(id, { startMinutes: late })).toBeNull()
    const fixed = await setRow(id, MON, SIX_PM, { fixed: true })

    expect(await save(id, { slots: [{ ...evening, startMinutes: NINE }] })).toBeNull()

    expect(await day(id, MON)).toEqual(['09:00 #1 Stretch friends', '18:00 #0 Evening friends'])
    expect((await rowAt(id, MON, SIX_PM)).id).toBe(fixed)
  })

  it('makes one session at a start added again, once the one left there is not Fixed', async () => {
    const id = await seed()
    const left = await setRow(id, MON, SIX_PM, { fixed: true })
    expect(await save(id, { slots: [] })).toBeNull()
    await db.update(events).set({ fixed: false }).where(eq(events.id, left))
    expect(await save(id, { slots: [evening] })).toBeNull()
    expect(await day(id, MON)).toEqual(['09:00 #0 Stretch friends', '18:00 #2 Evening friends'])
  })

  it('makes no second one at a start added again while the one left there is Fixed', async () => {
    const id = await seed()
    const left = await setRow(id, MON, SIX_PM, { fixed: true })
    expect(await save(id, { slots: [] })).toBeNull()
    expect(await save(id, { slots: [evening] })).toBeNull()
    const rows = await dayRows(id, MON)
    expect(rows.map((row) => [row.id === left, row.seriesSlot])).toEqual([
      [false, 0],
      [true, 2],
    ])
  })

  it('makes this evening’s session when one save removes the morning and moves the evening', async () => {
    const id = await seed()
    vi.setSystemTime(NOON)
    expect(await save(id, { startMinutes: SEVEN_PM, title: 'Evening', slots: [] })).toBeNull()
    expect(await day(id, MON)).toEqual(['09:00 #0 Stretch friends', '19:00 #0 Evening friends'])
  })

  it('makes no second session for a moved time whose session is checked in', async () => {
    const id = await seed()
    const { id: done } = await rowAt(id, MON, SIX_PM)
    await db
      .insert(checkIns)
      .values({ userId: OWNER, eventId: done, occurredAt: new Date(), results: [] })
    expect(await save(id, { slots: [{ ...evening, startMinutes: SEVEN_PM }] })).toBeNull()
    expect(await day(id, MON)).toEqual(['09:00 #0 Stretch friends', '18:00 #1 Evening friends'])
    expect(await day(id, WED)).toEqual(['09:00 #0 Stretch friends', '19:00 #1 Evening friends'])
  })

  it('refuses a save that leaves one session to stand for either of two times', async () => {
    const id = await seed()
    const third = { slot: 2, startMinutes: 21 * HOUR, durationMin: LENGTH, title: 'Late' }
    expect(await save(id, { slots: [evening, third] })).toBeNull()
    await setRow(id, WED, NINE, { fixed: true })
    await setRow(id, WED, SIX_PM, { fixed: true })
    const before = await day(id, WED)

    const moved = {
      startMinutes: NINE + HOUR,
      slots: [{ ...evening, startMinutes: SEVEN_PM }],
    }
    expect(await save(id, moved)).toBe(fixedSessionInTheWay('Wed, Mar 3, 9:00 AM'))
    expect(await day(id, WED)).toEqual(before)
  })

  it('names the session on the clock the person chose', async () => {
    const id = await seed()
    await db.update(calendarPrefs).set({ use24h: true }).where(eq(calendarPrefs.userId, OWNER))
    await setRow(id, WED, NINE, { fixed: true })
    expect(await save(id, { startMinutes: NINE + HOUR, slots: [] })).toBe(
      fixedSessionInTheWay('Wed, Mar 3, 09:00'),
    )
  })

  it('goes through when the sessions that would give up their times are only checked in', async () => {
    const id = await seed()
    const third = { slot: 2, startMinutes: 21 * HOUR, durationMin: LENGTH, title: 'Late' }
    expect(await save(id, { slots: [evening, third] })).toBeNull()
    for (const start of [NINE, SIX_PM]) {
      const { id: eventId } = await rowAt(id, WED, start)
      await db
        .insert(checkIns)
        .values({ userId: OWNER, eventId, occurredAt: new Date(), results: [] })
    }

    expect(
      await save(id, {
        startMinutes: NINE + HOUR,
        slots: [{ ...evening, startMinutes: SEVEN_PM }],
      }),
    ).toBeNull()

    expect(await day(id, WED)).toEqual([
      '09:00 #0 Stretch friends',
      '10:00 #0 Stretch friends',
      '18:00 #1 Evening friends',
    ])
  })
})

describe('a series with one time a day', () => {
  it('keeps one session on a day whose Fixed one was moved in from another day', async () => {
    const id = await seed([])
    const start = at(MON, 22 * HOUR)
    const moved = { startAt: start, endAt: new Date(+start + LENGTH * 60_000), fixed: true }
    await setRow(id, WED, NINE, moved)

    expect(await save(id, { durationMin: HOUR, visibility: 'busy' })).toBeNull()

    expect(await day(id, MON)).toEqual(['22:00 #0 Stretch busy'])
    expect(await day(id, WED)).toEqual(['09:00 #0 Stretch busy'])
  })
})
