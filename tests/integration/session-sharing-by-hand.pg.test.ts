import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Which sessions a series that shares more leaves as they are: the ones whose
// sharing the person set themselves (`events.sharing_by_hand`), against a real
// Postgres (docs/agents/testing-and-qa.md, "Postgres integration tests"). A row
// with no mark counts as set by hand once anything changed it. Only
// `next/cache`, `server-only`, `auth()` and the rate limit are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/auth', () => ({ auth: vi.fn() }))
vi.mock('@/lib/rate-limit-guard', () => ({ checkRateLimit: vi.fn() }))

import { eq } from 'drizzle-orm'
import { auth } from '@/auth'
import { db } from '@/db'
import { events } from '@/db/schema'
import { checkRateLimit } from '@/lib/rate-limit-guard'
import { editEvents } from '@/server/actions/event-bulk'
import { updateEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { countOpenedSessionsFor } from '@/server/core/series-opened-count'
import { generateEvents } from '@/server/generation'
import {
  dayOf,
  NEW_START_MINUTES,
  note,
  OWNER,
  pinToNoon,
  resetOwner,
  seedSeries,
  sessionOn,
  sessionsOf,
  shares,
  weekdayOf,
} from './series-sharing-fixture'

/** The session set by hand, the one "All in series" is asked from, and one nobody touched. */
const HAND = 10
const EDITED = 3
const PLAIN = 12
const DAYS_PER_WEEK = 7
/** The series as seeded: friends, the location off, one block of two shared. */
const SERIES = {
  visibility: 'friends',
  locationVisible: false,
  descriptionVisible: true,
  details: [note('n1', true), note('n2', false)],
} as const
const SEEDED = { ...SERIES, details: [...SERIES.details] }
const AS_SERIES = 'friends description n1'
const SHARE = { upcomingSharing: 'share' } as const

type Fields = Readonly<Record<string, unknown>>

async function setByHand(seriesId: string, day: number, fields: Fields): Promise<void> {
  const { id } = await sessionOn(seriesId, day)
  expect(await updateEventFor(OWNER, { id, ...fields })).toHaveProperty('data')
}

const markOn = async (seriesId: string, day: number): Promise<boolean | null> =>
  (await sessionOn(seriesId, day)).sharingByHand

async function saveSeries(id: string, change: Fields): Promise<void> {
  expect(await updateSeriesFor(OWNER, { id, ...change })).toHaveProperty('data')
}

async function saveAll(seriesId: string, fields: Fields, more: Fields = SHARE): Promise<void> {
  const { id } = await sessionOn(seriesId, EDITED)
  expect(await updateSeriesOccurrencesFor(OWNER, { eventId: id, fields, ...more })).toHaveProperty(
    'data',
  )
}

/** What every session from tomorrow on shares, by day. */
async function byDay(seriesId: string): Promise<Record<number, string>> {
  const rows = (await sessionsOf(seriesId)).filter((row) => dayOf(row.startAt!) > 0)
  return Object.fromEntries(rows.map((row) => [dayOf(row.startAt!), shares(row)]))
}

/** Takes the marks off every session, as rows from before the columns have them. */
async function unmark(seriesId: string): Promise<void> {
  await db
    .update(events)
    .set({ sharingByHand: null, madeBesideMoved: null })
    .where(eq(events.seriesId, seriesId))
}

/** The two ways a person shares a whole series more. */
const PATHS = [
  ['the series form', (id: string, change: Fields) => saveSeries(id, { ...change, ...SHARE })],
  ['"All in series"', (id: string, change: Fields) => saveAll(id, change)],
] as const

beforeAll(async () => {
  pinToNoon()
  await resetOwner()
  vi.mocked(auth).mockResolvedValue({ user: { id: OWNER } } as never)
  vi.mocked(checkRateLimit).mockResolvedValue('ok')
})
afterAll(() => {
  vi.useRealTimers()
})

let seriesId: string
beforeEach(async () => {
  seriesId = await seedSeries({ series: SEEDED })
})

describe('what sets the mark', () => {
  it.each([
    ['the level', { visibility: 'busy' }],
    ['the location', { locationVisible: true }],
    ['the description', { descriptionVisible: false }],
    ['a block', { details: [note('n1', false), note('n2', false)] }],
  ])('one session given another sharing: %s', async (_name, fields) => {
    await setByHand(seriesId, HAND, fields)
    expect(await markOn(seriesId, HAND)).toBe(true)
    expect(await markOn(seriesId, PLAIN)).toBe(false)
  })

  it.each([
    ['another title', { title: 'Long walk' }],
    ['a new color', { color: 'red' }],
    [
      'the sharing it has, sent again',
      { visibility: 'friends', locationVisible: false, descriptionVisible: true },
    ],
    ['a block added', { details: [...SEEDED.details, note('n3', true)] }],
  ])('not %s', async (_name, fields) => {
    await setByHand(seriesId, HAND, fields)
    expect(await markOn(seriesId, HAND)).toBe(false)
  })

  it('several sessions given a level at once, where it is another one', async () => {
    await setByHand(seriesId, HAND, { visibility: 'busy' })
    await unmark(seriesId)
    const ids = [(await sessionOn(seriesId, HAND)).id, (await sessionOn(seriesId, PLAIN)).id]

    expect(await editEvents({ ids, patch: { visibility: 'busy' } })).toHaveProperty('data')

    expect(await markOn(seriesId, HAND)).toBeNull()
    expect(await markOn(seriesId, PLAIN)).toBe(true)
    expect(await editEvents({ ids, patch: { color: null } })).toHaveProperty('data')
    expect(await markOn(seriesId, HAND)).toBeNull()
  })
})

describe.each(PATHS)('a series shared more through %s, its sessions too', (_name, save) => {
  it('leaves one set by hand, and only that one', async () => {
    await setByHand(seriesId, HAND, { visibility: 'busy' })
    await setByHand(seriesId, HAND, { visibility: 'friends' })

    await save(seriesId, { visibility: 'public', locationVisible: true })

    const after = await byDay(seriesId)
    expect(after[HAND]).toBe(AS_SERIES)
    expect(new Set(Object.values(after))).toEqual(
      new Set([AS_SERIES, 'public location description n1']),
    )
    expect(Object.values(after).filter((one) => one === AS_SERIES)).toHaveLength(1)
  })

  it('leaves the parts one set by hand does not share', async () => {
    await setByHand(seriesId, HAND, { descriptionVisible: false })
    const details = [note('n1', true), note('n2', true)]

    await save(seriesId, { visibility: 'public', details })

    const after = await byDay(seriesId)
    expect(after[HAND]).toBe('friends n1')
    expect(after[PLAIN]).toBe('public description n1 n2')
  })

  it('leaves one set by hand when the series was private in between', async () => {
    await setByHand(seriesId, HAND, { visibility: 'busy' })
    await save(seriesId, { visibility: 'private' })
    expect(new Set(Object.values(await byDay(seriesId)))).toEqual(
      new Set(['private description n1']),
    )

    await save(seriesId, { visibility: 'friends' })

    const after = await byDay(seriesId)
    expect(after[HAND]).toBe('private description n1')
    expect(after[PLAIN]).toBe(AS_SERIES)
    expect(await markOn(seriesId, HAND)).toBe(true)
  })

  it('opens every session of a series where nobody set one', async () => {
    await save(seriesId, { visibility: 'private' })
    await save(seriesId, { visibility: 'public' })
    expect(new Set(Object.values(await byDay(seriesId)))).toEqual(
      new Set(['public description n1']),
    )
  })

  it('reaches one set by hand when it shares less', async () => {
    await setByHand(seriesId, HAND, { visibility: 'public' })

    await save(seriesId, { visibility: 'busy' })

    expect((await byDay(seriesId))[HAND]).toBe('busy description n1')
    expect(await markOn(seriesId, HAND)).toBe(true)
  })

  it('takes one with no mark as set by hand once something changed it', async () => {
    await unmark(seriesId)
    await setByHand(seriesId, HAND, { title: 'Long walk' })

    await save(seriesId, { visibility: 'public' })

    const after = await byDay(seriesId)
    expect(after[HAND]).toBe(AS_SERIES)
    expect(after[PLAIN]).toBe('public description n1')
  })
})

describe('the count asked before the save', () => {
  it('leaves the sessions set by hand out, as the save does', async () => {
    const all = Object.keys(await byDay(seriesId)).length
    await setByHand(seriesId, HAND, { visibility: 'public' })
    await setByHand(seriesId, HAND, { visibility: 'friends' })
    const { id: eventId } = await sessionOn(seriesId, EDITED)
    const count = async (more: Fields): Promise<number> => {
      const answer = await countOpenedSessionsFor(OWNER, {
        seriesId,
        visibility: 'public',
        ...more,
      })
      return 'data' in answer ? answer.data.count : -1
    }
    // Tonight's session is upcoming too.
    expect(await count({})).toBe(all)
    expect(await count({ changesRule: true })).toBe(all)
    expect(await count({ eventId })).toBe(all)
  })

  it('counts the session "All in series" is asked from, set by hand or not', async () => {
    const before = Object.keys(await byDay(seriesId)).length + 1
    await setByHand(seriesId, EDITED, { visibility: 'busy' })
    await setByHand(seriesId, EDITED, { visibility: 'friends' })
    const { id: eventId } = await sessionOn(seriesId, EDITED)
    expect(
      await countOpenedSessionsFor(OWNER, { seriesId, eventId, visibility: 'public' }),
    ).toEqual({ data: { count: before } })
    await saveAll(seriesId, { visibility: 'public' })
    expect((await byDay(seriesId))[EDITED]).toBe('public description n1')
  })
})

describe('sessions made again by a rule edit', () => {
  it.each([
    ['a new start time', { startMinutes: NEW_START_MINUTES }],
    ['a new length', { durationMin: 90 }],
  ])('%s: the one set by hand keeps its sharing and its mark', async (_name, change) => {
    await setByHand(seriesId, HAND, { visibility: 'busy' })

    await saveSeries(seriesId, change)
    expect((await byDay(seriesId))[HAND]).toBe('busy description n1')
    expect(await markOn(seriesId, HAND)).toBe(true)
    expect(await markOn(seriesId, PLAIN)).toBe(false)

    await saveSeries(seriesId, { visibility: 'busy' })
    await saveSeries(seriesId, { visibility: 'public', ...SHARE })
    const after = await byDay(seriesId)
    expect(after[HAND]).toBe('busy description n1')
    expect(after[PLAIN]).toBe('public description n1')
  })

  it('an opening in the same save leaves the one set by hand', async () => {
    await setByHand(seriesId, HAND, { visibility: 'busy' })
    await setByHand(seriesId, HAND, { visibility: 'friends' })

    await saveSeries(seriesId, {
      visibility: 'public',
      startMinutes: NEW_START_MINUTES,
      ...SHARE,
    })

    const after = await byDay(seriesId)
    expect(after[HAND]).toBe(AS_SERIES)
    expect(after[PLAIN]).toBe('public description n1')
    expect(await markOn(seriesId, HAND)).toBe(true)
  })

  it('one with no mark that something changed is made again as set by hand', async () => {
    await unmark(seriesId)
    await setByHand(seriesId, HAND, { title: 'Long walk' })

    await saveSeries(seriesId, { startMinutes: NEW_START_MINUTES })

    expect(await markOn(seriesId, HAND)).toBe(true)
    expect(await markOn(seriesId, PLAIN)).toBe(false)
  })

  it('a kept opening makes it again with its mark', async () => {
    await setByHand(seriesId, HAND, { visibility: 'busy' })

    await saveSeries(seriesId, { visibility: 'public', startMinutes: NEW_START_MINUTES })

    expect(await markOn(seriesId, HAND)).toBe(true)
    expect(await markOn(seriesId, PLAIN)).toBe(false)
    expect((await byDay(seriesId))[HAND]).toBe('busy description n1')
  })
})

describe('a weekday changed for another', () => {
  const [stays, leaves, comes] = [HAND - 1, HAND, HAND + 1].map(weekdayOf) as [
    number,
    number,
    number,
  ]
  const onWeekday = async (weekday: number): Promise<readonly string[]> =>
    Object.entries(await byDay(seriesId))
      .filter(([day]) => weekdayOf(Number(day)) === weekday)
      .map(([, shared]) => shared)

  beforeEach(async () => {
    await saveSeries(seriesId, { freq: 'weekly', weekdays: [stays, leaves] })
  })

  it('gives each new session no more than the one it stands for, after sessions were kept', async () => {
    await saveSeries(seriesId, { visibility: 'busy' })
    await saveSeries(seriesId, { visibility: 'friends' })
    expect(new Set(await onWeekday(leaves))).toEqual(new Set(['busy description n1']))

    await saveSeries(seriesId, { weekdays: [stays, comes] })

    const made = await onWeekday(comes)
    expect(made.length).toBeGreaterThan(1)
    expect(new Set(made)).toEqual(new Set(['busy description n1']))
  })

  it('hands on the sharing and the mark of the one set by hand to the nearest', async () => {
    await setByHand(seriesId, HAND, { visibility: 'busy' })
    const others = (await onWeekday(leaves)).length - 1

    await saveSeries(seriesId, { weekdays: [stays, comes] })

    const made = await onWeekday(comes)
    expect(made.filter((one) => one === 'busy description n1')).toHaveLength(1)
    expect(made.filter((one) => one === AS_SERIES).length).toBeGreaterThanOrEqual(others - 1)
    expect((await byDay(seriesId))[HAND + 1]).toBe('busy description n1')
    expect(await markOn(seriesId, HAND + 1)).toBe(true)
    expect(await markOn(seriesId, HAND + 1 + DAYS_PER_WEEK)).toBe(false)
  })

  it('changes no level where nobody set a session', async () => {
    await saveSeries(seriesId, { weekdays: [stays, comes] })
    await generateEvents(OWNER)
    expect(new Set(Object.values(await byDay(seriesId)))).toEqual(new Set([AS_SERIES]))
  })

  it('a weekday added beside them is new', async () => {
    await setByHand(seriesId, HAND, { visibility: 'busy' })
    await saveSeries(seriesId, { weekdays: [stays, leaves, comes] })
    expect(new Set(await onWeekday(comes))).toEqual(new Set([AS_SERIES]))
  })

  it('refuses the save when the session it hands on from changed meanwhile', async () => {
    await setByHand(seriesId, HAND, { visibility: 'busy' })
    const { id } = await sessionOn(seriesId, HAND)
    const batch = db.batch.bind(db)
    const spy = vi.spyOn(db, 'batch').mockImplementationOnce(async (statements) => {
      await db.update(events).set({ visibility: 'private' }).where(eq(events.id, id))
      return batch(statements)
    })
    const answer = await updateSeriesFor(OWNER, { id: seriesId, weekdays: [stays, comes] })
    spy.mockRestore()
    expect(answer).toHaveProperty('error')
    expect((await sessionOn(seriesId, HAND)).visibility).toBe('private')
  })
})
