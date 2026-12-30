import { beforeAll, describe, expect, it, vi } from 'vitest'

// How many upcoming sessions a series save would open, asked before it
// (`countOpenedSessionsFor`), against a real Postgres: always the ones the same
// save with "Share them too" then opens. Only `next/cache` and `server-only`
// are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { openedParts, type Sharing } from '@/lib/sharing-strictness'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { countOpenedSessionsFor } from '@/server/core/series-opened-count'
import {
  FRIENDS,
  note,
  OWNER,
  resetOwner,
  seedSeries,
  sessionOn,
  sessionsOf,
  shares,
  weekdayOf,
} from './series-sharing-fixture'

const STRANGER = '5a000000-0000-4000-8000-0000000011ff'
const EDITED = 3
const CHECKED_IN = 5
const LINKED = 7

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

/** What every session shares, by its id. */
async function sharesById(seriesId: string): Promise<ReadonlyMap<string, string>> {
  return new Map((await sessionsOf(seriesId)).map((row) => [row.id, shares(row)]))
}

async function changedBy(seriesId: string, save: () => Promise<unknown>): Promise<number> {
  const before = await sharesById(seriesId)
  expect(await save()).toHaveProperty('data')
  const after = await sharesById(seriesId)
  return [...before].filter(([id, was]) => after.get(id) !== was).length
}

beforeAll(resetOwner)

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
      expect(counted).toEqual({ data: { count: await changedBy(seriesId, save) } })
    })

    it('counts what "All in series" then opens', async () => {
      const seriesId = await seedMixed(over)
      const { id: eventId } = await sessionOn(seriesId, EDITED)

      const counted = await countOpenedSessionsFor(OWNER, { seriesId, eventId, ...asked })

      const input = { eventId, fields: change, allowFixed: true, upcomingSharing: 'share' }
      const save = (): Promise<unknown> => updateSeriesOccurrencesFor(OWNER, input)
      expect(counted).toEqual({ data: { count: await changedBy(seriesId, save) } })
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
    const changed = await changedBy(seriesId, save)
    expect(changed).toBeGreaterThan(0)
    expect(answer).toEqual({ data: { count: changed } })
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
