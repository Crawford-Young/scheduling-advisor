import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

// How many upcoming sessions a series save would open, asked before it
// (`countOpenedSessionsFor`), against a real Postgres: always the ones the same
// save with "Share them too" then opens, and at a level that shows details only
// the ones another person then sees more of. Only `next/cache` and `server-only`
// are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, eq, ne } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { isStricter, openedParts, showsDetails, type Sharing } from '@/lib/sharing-strictness'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { countOpenedSessionsFor } from '@/server/core/series-opened-count'
import {
  dayOf,
  FRIENDS,
  NEW_START_MINUTES,
  note,
  OWNER,
  pinToNoon,
  resetOwner,
  seedSeries,
  sessionOn,
  sessionsOf,
  weekdayOf,
} from './series-sharing-fixture'

const STRANGER = '5a000000-0000-4000-8000-0000000011ff'
const EDITED = 3
const CHECKED_IN = 5
const LINKED = 7
/** Fewer than the generated weeks hold: enough to tell a count from a stray row. */
const MOST_OF_THEM = 30

type Change = Partial<Omit<Sharing, 'details'>> & { readonly details?: DetailBlock[] }

const CLOSED: Sharing = {
  visibility: 'busy',
  locationVisible: false,
  descriptionVisible: false,
  details: [note('n1', false), note('n2', false)],
}

/** Each part a save can open, and all of them at once. */
const CHANGES: readonly (readonly [string, Change])[] = [
  ['the level', { visibility: 'public' }],
  ['the location', { locationVisible: true }],
  ['the description', { descriptionVisible: true }],
  ['a block', { details: [note('n1', true), note('n2', false)] }],
  ['everything', { ...FRIENDS, details: [...FRIENDS.details] }],
]

/** The series closed, with sessions a person, a check-in and a link set apart. */
async function seedMixed(series: Partial<Sharing>): Promise<string> {
  return seedSeries({
    series: { ...CLOSED, ...series },
    byHand: {
      8: { visibility: 'private' },
      9: { visibility: 'public', locationVisible: true },
      10: { descriptionVisible: true, details: [note('n1', true), note('n2', false)] },
      11: { details: [note('n2', false)] },
      12: { fixed: true, visibility: 'busy' },
      13: { status: 'completed' },
      14: { visibility: 'private', locationVisible: true, descriptionVisible: true },
    },
    checkedIn: [CHECKED_IN],
    linked: [LINKED],
  })
}

/** `seedMixed`, the day the linked session was moved from left empty, as the import leaves it. */
async function seedForRule(series: Partial<Sharing>): Promise<string> {
  const seriesId = await seedMixed(series)
  const { id } = await sessionOn(seriesId, LINKED - 1)
  await db.delete(events).where(eq(events.id, id))
  return seriesId
}

/** Every session of the series fixed, and the series with them. */
async function fixAll(seriesId: string): Promise<void> {
  await db.update(eventSeries).set({ fixed: true }).where(eq(eventSeries.id, seriesId))
  await db.update(events).set({ fixed: true }).where(eq(events.seriesId, seriesId))
}

const sharedIds = ({ details }: Sharing): readonly string[] =>
  details.filter(({ shared }) => shared).map(({ id }) => id)

/** Whether `now` shares any part more than `was`, a block `was` did not have too. */
function sharesMore(was: Sharing, now: Sharing): boolean {
  return (
    isStricter(was.visibility, now.visibility) ||
    (now.locationVisible && !was.locationVisible) ||
    (now.descriptionVisible && !was.descriptionVisible) ||
    sharedIds(now).some((id) => !sharedIds(was).includes(id))
  )
}

/**
 * How many upcoming sessions share more after `save`, one made again found by its day.
 * Under a series that shows details then, only those that show them too.
 */
async function openedBy(seriesId: string, save: () => Promise<unknown>): Promise<number> {
  const started = Date.now()
  const before = (await sessionsOf(seriesId)).filter(({ startAt }) => startAt!.getTime() > started)
  expect(await save()).toEqual({ data: expect.anything() })
  const after = await sessionsOf(seriesId)
  const stood = new Set(before.map(({ id }) => id))
  const kept = new Map(after.map((row) => [row.id, row]))
  const made = new Map(
    after.filter(({ id }) => !stood.has(id)).map((row) => [dayOf(row.startAt!), row]),
  )
  const [series] = await db.select().from(eventSeries).where(eq(eventSeries.id, seriesId))
  const shownThere = showsDetails(series!.visibility)
  return before.filter((row) => {
    const now = kept.get(row.id) ?? made.get(dayOf(row.startAt!))
    if (now === undefined || !sharesMore(row, now)) return false
    return !shownThere || showsDetails(now.visibility)
  }).length
}

beforeAll(async () => {
  pinToNoon()
  await resetOwner()
})
afterAll(() => {
  vi.useRealTimers()
})

describe.each([
  ['busy', {}],
  ['private', { visibility: 'private' }],
] as const)('a %s series', (_level, over) => {
  describe.each(CHANGES)('with %s opened', (_part, change) => {
    const asked = openedParts({ ...CLOSED, ...over }, change)!

    it('counts what the series form then opens', async () => {
      const seriesId = await seedMixed(over)

      const counted = await countOpenedSessionsFor(OWNER, { seriesId, ...asked })

      const save = (): Promise<unknown> =>
        updateSeriesFor(OWNER, { id: seriesId, ...change, upcomingSharing: 'share' })
      expect(counted).toEqual({ data: { count: await openedBy(seriesId, save) } })
    })

    it('counts what "All in series" then opens', async () => {
      const seriesId = await seedMixed(over)
      const { id: eventId } = await sessionOn(seriesId, EDITED)

      const counted = await countOpenedSessionsFor(OWNER, { seriesId, eventId, ...asked })

      const input = { eventId, fields: change, allowFixed: true, upcomingSharing: 'share' }
      const save = (): Promise<unknown> => updateSeriesOccurrencesFor(OWNER, input)
      expect(counted).toEqual({ data: { count: await openedBy(seriesId, save) } })
    })

    it('counts what the series form then opens with a new time', async () => {
      const seriesId = await seedForRule(over)

      const counted = await countOpenedSessionsFor(OWNER, {
        seriesId,
        ...asked,
        changesRule: true,
      })

      const input = { ...change, startMinutes: NEW_START_MINUTES, upcomingSharing: 'share' }
      const save = (): Promise<unknown> => updateSeriesFor(OWNER, { id: seriesId, ...input })
      expect(counted).toEqual({ data: { count: await openedBy(seriesId, save) } })
    })

    it('counts what the series form then opens of a fixed series freed with a new time', async () => {
      const seriesId = await seedForRule(over)
      await fixAll(seriesId)

      const counted = await countOpenedSessionsFor(OWNER, {
        seriesId,
        ...asked,
        changesRule: true,
      })

      const input = { ...change, startMinutes: NEW_START_MINUTES, upcomingSharing: 'share' }
      const save = (): Promise<unknown> =>
        updateSeriesFor(OWNER, { id: seriesId, fixed: false, ...input })
      const opened = await openedBy(seriesId, save)
      expect(opened).toBeGreaterThan(MOST_OF_THEM)
      expect(counted).toEqual({ data: { count: opened } })
    })

    it('counts none of a fixed series freed with its rule as it was', async () => {
      const seriesId = await seedForRule(over)
      await fixAll(seriesId)

      const counted = await countOpenedSessionsFor(OWNER, { seriesId, ...asked })

      const input = { ...change, fixed: false, upcomingSharing: 'share' }
      const save = (): Promise<unknown> => updateSeriesFor(OWNER, { id: seriesId, ...input })
      expect(await openedBy(seriesId, save)).toBe(0)
      expect(counted).toEqual({ data: { count: 0 } })
    })
  })
})

describe('countOpenedSessionsFor', () => {
  it('counts the event "All in series" is asked from when it alone is stricter', async () => {
    const seriesId = await seedSeries({ byHand: { [EDITED]: { visibility: 'private' } } })
    const { id: eventId } = await sessionOn(seriesId, EDITED)

    expect(
      await countOpenedSessionsFor(OWNER, { seriesId, eventId, visibility: 'friends' }),
    ).toEqual({ data: { count: 1 } })
  })

  it('leaves out the days that have a list of their own', async () => {
    const seriesId = await seedSeries({ series: { details: [note('n1', false)] } })
    const weekday = weekdayOf(EDITED)
    await db
      .update(eventSeries)
      .set({ dayVariants: [{ weekday, details: [note('n1', false)] }] })
      .where(eq(eventSeries.id, seriesId))

    const answer = await countOpenedSessionsFor(OWNER, { seriesId, sharedBlockIds: ['n1'] })

    const save = (): Promise<unknown> =>
      updateSeriesFor(OWNER, {
        id: seriesId,
        details: [note('n1', true)],
        upcomingSharing: 'share',
      })
    const changed = await openedBy(seriesId, save)
    expect(changed).toBeGreaterThan(0)
    expect(answer).toEqual({ data: { count: changed } })
  })

  it('counts no session whose own level hides what the save switches on', async () => {
    const closed = { ...CLOSED, visibility: 'friends' as const }
    const seriesId = await seedSeries({ series: closed })
    const { id: eventId } = await sessionOn(seriesId, EDITED)
    await db
      .update(events)
      .set({ visibility: 'private' })
      .where(and(eq(events.seriesId, seriesId), ne(events.id, eventId)))
    const change = { locationVisible: true, descriptionVisible: true } as const

    for (const from of [{}, { eventId }]) {
      expect(await countOpenedSessionsFor(OWNER, { seriesId, ...from, ...change })).toEqual({
        data: { count: 1 },
      })
    }
    const save = (): Promise<unknown> =>
      updateSeriesFor(OWNER, { id: seriesId, ...change, upcomingSharing: 'share' })
    expect(await openedBy(seriesId, save)).toBe(1)
  })

  it('reads the level the save writes, a stricter one too', async () => {
    const seriesId = await seedSeries({
      series: { ...CLOSED, visibility: 'public' },
      byHand: { [EDITED]: { visibility: 'private' } },
    })
    const change = { visibility: 'friends', locationVisible: true } as const

    const counted = await countOpenedSessionsFor(OWNER, { seriesId, ...change })

    const save = (): Promise<unknown> =>
      updateSeriesFor(OWNER, { id: seriesId, ...change, upcomingSharing: 'share' })
    const opened = await openedBy(seriesId, save)
    expect(opened).toBeGreaterThan(MOST_OF_THEM)
    expect(counted).toEqual({ data: { count: opened } })
  })

  it('counts none where the save opens nothing', async () => {
    const seriesId = await seedSeries()
    const { id: eventId } = await sessionOn(seriesId, EDITED)

    for (const from of [{}, { eventId }]) {
      expect(await countOpenedSessionsFor(OWNER, { seriesId, ...from })).toEqual({
        data: { count: 0 },
      })
      expect(
        await countOpenedSessionsFor(OWNER, { seriesId, ...from, visibility: 'busy' }),
      ).toEqual({ data: { count: 0 } })
    }
  })

  it("counts none of another person's series, nor from an event outside it", async () => {
    const seriesId = await seedSeries({ series: { visibility: 'private' } })
    const { id: eventId } = await sessionOn(seriesId, EDITED)
    await db.update(events).set({ seriesId: null }).where(eq(events.id, eventId))
    const none = { data: { count: 0 } }

    expect(
      await countOpenedSessionsFor(OWNER, { seriesId, eventId, visibility: 'friends' }),
    ).toEqual(none)
    const other = (await sessionOn(seriesId, CHECKED_IN)).id
    for (const from of [{}, { eventId: other }]) {
      expect(
        await countOpenedSessionsFor(STRANGER, { seriesId, ...from, visibility: 'friends' }),
      ).toEqual(none)
    }
  })

  it('refuses anything but the ids and the parts', async () => {
    expect(await countOpenedSessionsFor(OWNER, { seriesId: 'x' })).toHaveProperty('error')
    expect(
      await countOpenedSessionsFor(OWNER, { seriesId: STRANGER, title: 'Row' }),
    ).toHaveProperty('error')
  })
})
