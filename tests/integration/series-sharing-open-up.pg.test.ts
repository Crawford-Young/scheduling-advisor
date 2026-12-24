import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// Opening a series up (a looser level, or a share switched on) moves its
// upcoming sessions with it, against a real Postgres (docs/agents/testing-and-qa.md,
// "Postgres integration tests"): the ones that sat where the series sat. One a
// person made stricter stays, and so does every session a save does not open
// today: past, completed and fixed ones. Only `next/cache` and
// `server-only` are mocked. A merged series: series-merge-sessions.pg.test.ts.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { SERIES_CHANGED } from '@/lib/refusals'
import { SERIES_EDIT_FAILED } from '@/lib/schemas/event-bulk'
import type { Sharing } from '@/lib/sharing-strictness'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  at,
  dayOf,
  NEW_HOUR,
  NEW_START_MINUTES,
  note,
  OWNER,
  PAST,
  PAST_DONE,
  resetOwner,
  seedSeries,
  seriesRow,
  sessionOn,
  sessionsOf,
  shares,
  sharesOn,
  START_HOUR,
  weekdayOf,
} from './series-sharing-fixture'
import { justBefore, restoreFetch } from './support/race'

const EDITED = 3
const HAND = 10
const FIXED = 12
const CHECKED_IN = 14
const LINKED = 16
const PLAIN = 17
/** The same weekday as `HAND`. */
const HAND_TOO = 24
const LEAD_MINUTES = 10
const SERIES_ROW_UPDATE = 'update "event_series"'

/** A series that shares little: every part can open. */
const CLOSED = {
  visibility: 'busy',
  locationVisible: false,
  descriptionVisible: false,
  details: [note('n1', false), note('n2', true)],
} satisfies Sharing
const OPEN = {
  visibility: 'friends' as const,
  locationVisible: true,
  descriptionVisible: true,
  details: [note('n1', true), note('n2', true)],
}
const WAS = 'busy n2'
const OPENED = 'friends location description n1 n2'

type Change = Partial<Omit<typeof OPEN, 'visibility'> & Pick<Sharing, 'visibility'>>

async function save(seriesId: string, change: Record<string, unknown>): Promise<void> {
  expect(await updateSeriesFor(OWNER, { id: seriesId, ...change })).toHaveProperty('data')
}

async function saveAll(seriesId: string, fields: Change): Promise<void> {
  const { id: eventId } = await sessionOn(seriesId, EDITED)
  expect(await updateSeriesOccurrencesFor(OWNER, { eventId, fields })).toHaveProperty('data')
}

/** The two places a person opens a series up, and the guarded mode MCP and Cy use. */
const PATHS = [
  { name: 'the series form', open: save },
  {
    name: 'the series form, with another change that is carried',
    open: (seriesId: string, change: Change) =>
      save(seriesId, { ...change, title: 'Night walk', remindMinutesBefore: LEAD_MINUTES }),
  },
  { name: '"All in series"', open: saveAll },
  {
    name: '"All in series" that refuses fixed sessions',
    open: async (seriesId: string, fields: Change) => {
      const { id: eventId } = await sessionOn(seriesId, EDITED)
      expect(
        await updateSeriesOccurrencesFor(OWNER, { eventId, fields }, { unlessFixed: true }),
      ).toHaveProperty('data')
    },
  },
] as const

/** Every session on `day`, first to last. */
async function rowsOn(seriesId: string, day: number): Promise<string[]> {
  return (await sessionsOf(seriesId)).filter((row) => dayOf(row.startAt!) === day).map(shares)
}

beforeAll(resetOwner)
afterEach(restoreFetch)

describe.each(PATHS)('opening a series up through $name', ({ open }) => {
  // The linked one sits at busy: a private one is ruled on in its own describe below.
  it('moves the upcoming sessions that sat at its old sharing', async () => {
    const seriesId = await seedSeries({
      series: CLOSED,
      checkedIn: [CHECKED_IN],
      linked: [LINKED],
    })

    await open(seriesId, OPEN)

    expect(shares(await seriesRow(seriesId))).toBe(OPENED)
    expect(await sharesOn(seriesId, [EDITED, PLAIN, CHECKED_IN, LINKED])).toEqual({
      [EDITED]: OPENED,
      [PLAIN]: OPENED,
      [CHECKED_IN]: OPENED,
      [LINKED]: OPENED,
    })
  })

  it('leaves the past and completed ones', async () => {
    const seriesId = await seedSeries({
      series: CLOSED,
      byHand: { [HAND]: { status: 'completed' } },
    })

    await open(seriesId, OPEN)

    expect(await sharesOn(seriesId, [PAST, PAST_DONE, HAND])).toEqual({
      [PAST]: WAS,
      [PAST_DONE]: WAS,
      [HAND]: WAS,
    })
  })

  it('leaves a stricter level, and opens the parts of that session that were not', async () => {
    const seriesId = await seedSeries({
      series: CLOSED,
      byHand: { [HAND]: { visibility: 'private' } },
    })

    await open(seriesId, OPEN)

    expect(await sharesOn(seriesId, [HAND, HAND_TOO])).toEqual({
      [HAND]: 'private location description n1 n2',
      [HAND_TOO]: OPENED,
    })
  })

  it('leaves a share a person switched off where the series had it on', async () => {
    const seriesId = await seedSeries({
      series: { ...CLOSED, locationVisible: true },
      byHand: {
        [HAND]: { locationVisible: false, details: [note('n1', false), note('n2', false)] },
      },
    })

    await open(seriesId, OPEN)

    expect(await sharesOn(seriesId, [HAND, PLAIN])).toEqual({
      [HAND]: 'friends description n1',
      [PLAIN]: OPENED,
    })
  })

  it('leaves a session made stricter while the save was on its way', async () => {
    const seriesId = await seedSeries({ series: CLOSED })
    const { id } = await sessionOn(seriesId, HAND)
    const ran = justBefore(SERIES_ROW_UPDATE, () =>
      db.update(events).set({ visibility: 'private' }).where(eq(events.id, id)),
    )

    await open(seriesId, { visibility: 'public' })

    expect(ran()).toBe(true)
    expect(await sharesOn(seriesId, [HAND, PLAIN])).toEqual({
      [HAND]: 'private n2',
      [PLAIN]: 'public n2',
    })
  })
})

describe('opening a series up through the series form', () => {
  it('writes only the sessions it opens', async () => {
    const seriesId = await seedSeries({
      series: CLOSED,
      byHand: { [HAND]: { visibility: 'private' } },
    })
    const before = await sessionOn(seriesId, HAND)

    await save(seriesId, { visibility: 'friends' })

    expect(await sessionOn(seriesId, HAND)).toEqual(before)
    expect((await sessionOn(seriesId, PLAIN)).visibility).toBe('friends')
  })

  it.each([
    ['a session fixed on its own', {}],
    ['one the same save unfixes', { fixed: false }],
  ])('leaves %s', async (_, change) => {
    const seriesId = await seedSeries({ series: CLOSED, byHand: { [FIXED]: { fixed: true } } })
    if ('fixed' in change) {
      await db.update(eventSeries).set({ fixed: true }).where(eq(eventSeries.id, seriesId))
    }

    await save(seriesId, { ...OPEN, ...change })

    expect(await sharesOn(seriesId, [FIXED, PLAIN])).toEqual({ [FIXED]: WAS, [PLAIN]: OPENED })
  })

  it('opens the sessions the same save makes fixed', async () => {
    const seriesId = await seedSeries({ series: CLOSED })

    await save(seriesId, { ...OPEN, fixed: true })

    expect(await sessionOn(seriesId, PLAIN)).toMatchObject({ fixed: true, visibility: 'friends' })
  })

  // Google's own private flag is stored as that level alone, so the row may be
  // one its owner marked private there: the stricter reading holds.
  it.each([
    ['a series that was private too', { ...CLOSED, visibility: 'private' as const }, {}],
    ['a series that was not', CLOSED, {}],
    ['a series given a new time by the same save', CLOSED, { startMinutes: NEW_START_MINUTES }],
  ])('leaves a private session linked to Google, on %s', async (_, series, change) => {
    const seriesId = await seedSeries({
      series,
      byHand: { [LINKED]: { visibility: 'private' }, [HAND]: { visibility: 'private' } },
      linked: [LINKED],
    })
    const rowsBefore = await sessionsOf(seriesId)
    const linked = rowsBefore.find(({ startAt }) => dayOf(startAt!) === LINKED)!

    await save(seriesId, { ...OPEN, ...change })

    expect((await sessionsOf(seriesId)).find(({ id }) => id === linked.id)).toEqual(linked)
    // One nothing links moves, part by part.
    expect(shares(await sessionOn(seriesId, HAND))).toBe(
      series.visibility === 'private' ? OPENED : 'private location description n1 n2',
    )
  })

  it('leaves a session a person had opened further than the series', async () => {
    const seriesId = await seedSeries({
      series: CLOSED,
      byHand: { [HAND]: { visibility: 'public' } },
    })

    await save(seriesId, { visibility: 'friends' })

    expect(await sharesOn(seriesId, [HAND, PLAIN])).toEqual({
      [HAND]: 'public n2',
      [PLAIN]: 'friends n2',
    })
  })

  it('one part opened and another made stricter, in one save', async () => {
    const seriesId = await seedSeries({
      series: CLOSED,
      byHand: { [HAND]: { visibility: 'private' } },
    })

    await save(seriesId, {
      visibility: 'public',
      details: [note('n1', true), note('n2', false)],
    })

    expect(await sharesOn(seriesId, [PAST, HAND, PLAIN])).toEqual({
      [PAST]: 'busy',
      [HAND]: 'private n1',
      [PLAIN]: 'public n1',
    })
  })

  it('a block shared on one weekday alone opens on that weekday alone', async () => {
    const seriesId = await seedSeries({ series: CLOSED })

    await save(seriesId, {
      dayVariants: [{ weekday: weekdayOf(HAND), details: [note('n1', true), note('n2', true)] }],
    })

    expect(await sharesOn(seriesId, [PAST, HAND, HAND_TOO, PLAIN + 1])).toEqual({
      [PAST]: WAS,
      [HAND]: 'busy n1 n2',
      [HAND_TOO]: 'busy n1 n2',
      [PLAIN + 1]: WAS,
    })
  })

  it('a rule change opens the sessions it keeps too, but for the fixed ones', async () => {
    const seriesId = await seedSeries({
      series: CLOSED,
      byHand: { [FIXED]: { fixed: true }, [HAND]: { visibility: 'private' } },
      checkedIn: [CHECKED_IN, HAND],
      linked: [LINKED],
    })

    await save(seriesId, { ...OPEN, startMinutes: NEW_START_MINUTES })

    expect((await sessionOn(seriesId, PLAIN)).startAt).toEqual(at(PLAIN, NEW_HOUR))
    expect(await rowsOn(seriesId, PLAIN)).toEqual([OPENED])
    // The kept one at its old time, and the new one beside it.
    expect(await rowsOn(seriesId, CHECKED_IN)).toEqual([OPENED, OPENED])
    expect(await rowsOn(seriesId, LINKED)).toEqual([OPENED, OPENED])
    const stricter = 'private location description n1 n2'
    expect(await rowsOn(seriesId, HAND)).toEqual([stricter, stricter])
    expect(await rowsOn(seriesId, FIXED)).toEqual([WAS])
  })

  it('a rule change leaves the checked-in session its new end takes out of the series', async () => {
    const seriesId = await seedSeries({ series: CLOSED, checkedIn: [LINKED] })
    const { id } = await sessionOn(seriesId, LINKED)

    await save(seriesId, { ...OPEN, until: at(CHECKED_IN, START_HOUR + 1).toISOString() })

    const [left] = await db.select().from(events).where(eq(events.id, id))
    expect(left).toMatchObject({ seriesId: null })
    expect(shares(left!)).toBe(WAS)
  })
})

// The level is compared with the one stored when the save is written, never
// with the one the save read or the form showed.
describe('a series whose own sharing changed while the save was on its way', () => {
  const AWAY = [
    {
      name: 'the level, made stricter',
      set: { visibility: 'private' as const },
      sent: { visibility: 'public' as const },
    },
    {
      name: 'the level, already opened part of the way',
      set: { visibility: 'friends' as const },
      sent: { visibility: 'public' as const },
    },
    {
      name: 'the location, already on',
      set: { locationVisible: true },
      sent: { locationVisible: true },
    },
    {
      name: 'the description, already on',
      set: { descriptionVisible: true },
      sent: { descriptionVisible: true },
    },
    {
      name: 'a block, already shared',
      set: { details: [note('n1', true), note('n2', true)] },
      sent: { details: [note('n1', true), note('n2', true)], detailsSharedChanged: ['n1'] },
    },
    {
      name: 'a level sent as it was read',
      set: { visibility: 'private' as const },
      sent: { visibility: 'busy' as const },
    },
    {
      name: 'a level between the one read and the one stored',
      series: { visibility: 'friends' as const },
      set: { visibility: 'private' as const },
      sent: { visibility: 'busy' as const },
    },
    {
      name: 'the location, sent on as it was read',
      series: { locationVisible: true },
      set: { locationVisible: false },
      sent: { locationVisible: true },
    },
    {
      name: 'a block, sent shared as it was read',
      set: { details: [note('n1', false), note('n2', false)] },
      sent: { details: [note('n1', false), note('n2', true)] },
    },
  ]
  const SAVES = [
    {
      path: 'the series form',
      send: (seriesId: string, sent: object) => updateSeriesFor(OWNER, { id: seriesId, ...sent }),
      // The dialog that sent it still holds the old sharing (cybond-specs#58).
      error: SERIES_CHANGED,
    },
    {
      path: '"All in series"',
      send: async (seriesId: string, fields: object) =>
        updateSeriesOccurrencesFor(OWNER, {
          eventId: (await sessionOn(seriesId, EDITED)).id,
          fields,
        }),
      error: SERIES_EDIT_FAILED,
    },
    {
      path: '"All in series" that refuses fixed sessions',
      send: async (seriesId: string, fields: object) =>
        updateSeriesOccurrencesFor(
          OWNER,
          { eventId: (await sessionOn(seriesId, EDITED)).id, fields },
          { unlessFixed: true },
        ),
      error: SERIES_EDIT_FAILED,
    },
  ]

  it.each(SAVES.flatMap((path) => AWAY.map((away) => ({ ...path, ...away }))))(
    '$path, $name: writes nothing and says why',
    async ({ send, error, series, set, sent }) => {
      const seriesId = await seedSeries({ series: { ...CLOSED, ...series } })
      const sessions = await sessionsOf(seriesId)
      const ran = justBefore(SERIES_ROW_UPDATE, () =>
        db.update(eventSeries).set(set).where(eq(eventSeries.id, seriesId)),
      )

      expect(await send(seriesId, sent)).toEqual({ error })

      expect(ran()).toBe(true)
      expect(await seriesRow(seriesId)).toMatchObject(set)
      expect(await sessionsOf(seriesId)).toEqual(sessions)
    },
  )

  it.each(SAVES)('$path: a stricter one made stricter still goes through', async ({ send }) => {
    const seriesId = await seedSeries({ series: { ...CLOSED, visibility: 'public' } })
    const ran = justBefore(SERIES_ROW_UPDATE, () =>
      db.update(eventSeries).set({ visibility: 'friends' }).where(eq(eventSeries.id, seriesId)),
    )

    expect(await send(seriesId, { visibility: 'private' })).toHaveProperty('data')

    expect(ran()).toBe(true)
    expect(await sharesOn(seriesId, [EDITED, PLAIN])).toEqual({
      [EDITED]: 'private n2',
      [PLAIN]: 'private n2',
    })
  })
})
