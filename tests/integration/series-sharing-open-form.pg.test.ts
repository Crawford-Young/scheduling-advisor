import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// What an edit form sends when only its title changed, saved on a series whose
// sharing was made stricter after the form opened, against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"). The payloads
// come from the client's own helpers. Only `next/cache` and `server-only` are
// mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import {
  changedDetails,
  changedSharing,
  sharedChanges,
  sharingSeed,
  type SharingSeed,
} from '@/lib/changed-sharing'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { seriesScopeEdit } from '@/lib/series-scope-edit'
import { loosensSharing } from '@/lib/sharing-strictness'
import { updateEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  FRIENDS,
  NEW_START_MINUTES,
  note,
  OWNER,
  PAST_DONE,
  resetOwner,
  seedSeries,
  seriesRow,
  sessionOn,
  shares,
  sharesOn,
  weekdayOf,
} from './series-sharing-fixture'
import { justBefore, restoreFetch } from './support/race'

const EDITED = 3
const LATER = 10
const TITLE = 'Long walk'
const STRICTER: SharingSeed = {
  visibility: 'busy',
  locationVisible: false,
  descriptionVisible: false,
}
// The detail blocks stay as they were seeded.
const STRICTER_SHARES = 'busy n1 n2'

beforeAll(resetOwner)
afterEach(restoreFetch)

/** The series' sharing saved from somewhere else, reaching its sessions. */
async function makeStricter(seriesId: string): Promise<void> {
  expect(await updateSeriesFor(OWNER, { id: seriesId, ...STRICTER })).toHaveProperty('data')
  expect(shares(await seriesRow(seriesId))).toBe(STRICTER_SHARES)
}

async function expectStricterWithNewTitle(seriesId: string): Promise<void> {
  const series = await seriesRow(seriesId)
  expect(series.title).toBe(TITLE)
  expect(shares(series)).toBe(STRICTER_SHARES)
  expect(await sharesOn(seriesId, [EDITED, LATER])).toEqual({
    [EDITED]: STRICTER_SHARES,
    [LATER]: STRICTER_SHARES,
  })
}

describe('a title-only save from a form opened before the sharing got stricter', () => {
  it('"Edit series" leaves the series and its sessions at the stricter sharing', async () => {
    const seriesId = await seedSeries()
    const opened = await seriesRow(seriesId)
    // The form reports the sharing it shows with every save.
    const values = { title: TITLE, ...sharingSeed(opened) }

    await makeStricter(seriesId)
    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        title: values.title,
        ...changedSharing(values, sharingSeed(opened)),
      }),
    ).toHaveProperty('data')

    await expectStricterWithNewTitle(seriesId)
  })

  it('"All in series" leaves the series and its sessions at the stricter sharing', async () => {
    const seriesId = await seedSeries()
    const opened = await sessionOn(seriesId, EDITED)
    const seeded = { fixed: opened.fixed, ...sharingSeed(opened), details: opened.details }
    const values = {
      title: TITLE,
      startAt: opened.startAt!.toISOString(),
      endAt: opened.endAt!.toISOString(),
      allDay: opened.allDay,
      color: opened.color,
      location: opened.location,
      description: opened.description,
      fixed: opened.fixed,
      ...sharingSeed(opened),
    }

    await makeStricter(seriesId)
    // The calendar refreshed under the open form: the row it holds is the stricter one.
    const live = await sessionOn(seriesId, EDITED)
    const edit = seriesScopeEdit(
      values,
      {
        ...live,
        start: live.startAt!.toISOString(),
        end: live.endAt!.toISOString(),
        remindMinutesBefore: null,
      },
      seeded,
    )
    expect(await updateSeriesOccurrencesFor(OWNER, { eventId: opened.id, ...edit })).toHaveProperty(
      'data',
    )

    await expectStricterWithNewTitle(seriesId)
    expect((await sessionOn(seriesId, LATER)).title).toBe(TITLE)
  })
})

// The form opened with n1 and n2 shared; n1 was unshared elsewhere since. The
// person gave n1 a new text, switched n2 off and added a shared block.
describe('a save of the blocks from a form opened before one was unshared', () => {
  const RETEXTED: DetailBlock[] = [{ ...note('n1', true), text: 'New text' }]
  const EDITED_BLOCKS: DetailBlock[] = [...RETEXTED, note('n2', false), note('new', true)]

  async function unshareFirst(seriesId: string): Promise<void> {
    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        details: [note('n1', false), note('n2', true)],
        detailsSharedChanged: ['n1'],
      }),
    ).toHaveProperty('data')
    expect(await sharesOn(seriesId, [EDITED, LATER])).toEqual({
      [EDITED]: 'friends location description n2',
      [LATER]: 'friends location description n2',
    })
  }

  function expectBlocks(row: { readonly details: readonly DetailBlock[] }): void {
    expect(row.details).toEqual([
      { ...note('n1', false), text: 'New text' },
      note('n2', false),
      note('new', true),
    ])
  }

  it('"This event" keeps it unshared, with the new text', async () => {
    const seriesId = await seedSeries()
    const opened = await sessionOn(seriesId, EDITED)
    await unshareFirst(seriesId)

    expect(
      await updateEventFor(OWNER, {
        id: opened.id,
        ...changedDetails(EDITED_BLOCKS, opened.details),
      }),
    ).toHaveProperty('data')

    expectBlocks(await sessionOn(seriesId, EDITED))
    expect(await sharesOn(seriesId, [LATER])).toEqual({
      [LATER]: 'friends location description n2',
    })
  })

  it('"Edit series" keeps it unshared, on a weekday’s own blocks too', async () => {
    const seriesId = await seedSeries()
    const weekday = weekdayOf(EDITED)
    const own = (details: DetailBlock[]) => ({ dayVariants: [{ weekday, details }] })
    expect(
      await updateSeriesFor(OWNER, { id: seriesId, ...own([note('n1', true), note('n2', true)]) }),
    ).toHaveProperty('data')
    const opened = await seriesRow(seriesId)
    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        details: [note('n1', false), note('n2', true)],
        detailsSharedChanged: ['n1'],
        ...own([note('n1', false), note('n2', true)]),
        dayVariantsSharedChanged: [{ weekday, ids: ['n1'] }],
      }),
    ).toHaveProperty('data')

    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        ...changedDetails(EDITED_BLOCKS, opened.details),
        ...own(EDITED_BLOCKS),
        dayVariantsSharedChanged: [
          { weekday, ids: sharedChanges(EDITED_BLOCKS, opened.dayVariants[0]!.details!) },
        ],
      }),
    ).toHaveProperty('data')

    const series = await seriesRow(seriesId)
    expectBlocks(series)
    expectBlocks({ details: series.dayVariants[0]!.details! })
    // Its sessions keep their own blocks; the one it switched off goes off there.
    expect(await sharesOn(seriesId, [EDITED, LATER])).toEqual({
      [EDITED]: 'friends location description',
      [LATER]: 'friends location description',
    })
  })

  it('"All in series" keeps it unshared on the series and every session', async () => {
    const seriesId = await seedSeries()
    const opened = await sessionOn(seriesId, EDITED)
    await unshareFirst(seriesId)
    // One session shares it again, by hand.
    const byHand = await sessionOn(seriesId, LATER)
    expect(
      await updateEventFor(OWNER, {
        id: byHand.id,
        details: [note('n1', true), note('n2', true)],
        detailsSharedChanged: ['n1'],
      }),
    ).toHaveProperty('data')

    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: opened.id,
        fields: changedDetails(EDITED_BLOCKS, opened.details),
      }),
    ).toHaveProperty('data')

    expectBlocks(await seriesRow(seriesId))
    expectBlocks(await sessionOn(seriesId, EDITED))
    expectBlocks(await sessionOn(seriesId, LATER + 1))
    expect((await sessionOn(seriesId, LATER)).details).toEqual([
      ...RETEXTED,
      note('n2', false),
      note('new', true),
    ])
  })

  it.each(['event', 'series', 'all'] as const)(
    'a block removed in the form stays removed (%s)',
    async (path) => {
      const seriesId = await seedSeries()
      const opened = await sessionOn(seriesId, EDITED)
      await unshareFirst(seriesId)
      const blocks = changedDetails([note('n2', true)], opened.details)
      const save = {
        event: () => updateEventFor(OWNER, { id: opened.id, ...blocks }),
        series: () => updateSeriesFor(OWNER, { id: seriesId, ...blocks }),
        all: () => updateSeriesOccurrencesFor(OWNER, { eventId: opened.id, fields: blocks }),
      }[path]
      expect(await save()).toHaveProperty('data')

      const saved =
        path === 'series' ? await seriesRow(seriesId) : await sessionOn(seriesId, EDITED)
      expect(saved.details).toEqual([note('n2', true)])
    },
  )
})

// Each save below names no block it changed the Shared of (`[]`), but where it says so.
describe('a block whose Shared a save does not name', () => {
  const OFF: DetailBlock[] = [note('n1', false), note('n2', true)]
  const RETEXTED: DetailBlock[] = [{ ...note('n1', true), text: 'New text' }, note('n2', true)]
  const RETEXTED_OFF: DetailBlock[] = [{ ...note('n1', false), text: 'New text' }, note('n2', true)]
  const SERIES_UPDATE = 'update "event_series"'
  const ON_SHARES = 'friends location description n1 n2'
  const OFF_SHARES = 'friends location description n2'

  async function allInSeries(
    seriesId: string,
    details: DetailBlock[],
    detailsSharedChanged: string[] = [],
  ): Promise<void> {
    const { id } = await sessionOn(seriesId, EDITED)
    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId: id,
        fields: { details, detailsSharedChanged },
      }),
    ).toHaveProperty('data')
  }

  async function setSeries(
    seriesId: string,
    to: Partial<(typeof eventSeries)['$inferInsert']>,
  ): Promise<void> {
    await db.update(eventSeries).set(to).where(eq(eventSeries.id, seriesId))
  }

  describe('unshared while the save is on its way', () => {
    it('"This event" keeps it unshared', async () => {
      const seriesId = await seedSeries()
      const { id } = await sessionOn(seriesId, EDITED)
      const ran = justBefore('update "events"', () =>
        db.update(events).set({ details: OFF }).where(eq(events.id, id)),
      )
      expect(
        await updateEventFor(OWNER, { id, details: RETEXTED, detailsSharedChanged: [] }),
      ).toHaveProperty('data')

      expect(ran()).toBe(true)
      expect((await sessionOn(seriesId, EDITED)).details).toEqual(RETEXTED_OFF)
    })

    it('"Edit series" keeps it unshared', async () => {
      const seriesId = await seedSeries()
      const ran = justBefore(SERIES_UPDATE, () => setSeries(seriesId, { details: OFF }))
      expect(
        await updateSeriesFor(OWNER, {
          id: seriesId,
          details: RETEXTED,
          detailsSharedChanged: [],
        }),
      ).toHaveProperty('data')

      expect(ran()).toBe(true)
      expect((await seriesRow(seriesId)).details).toEqual(RETEXTED_OFF)
    })

    it('"Edit series" with a new title leaves a level and a share made stricter', async () => {
      const seriesId = await seedSeries()
      const ran = justBefore(SERIES_UPDATE, () => setSeries(seriesId, STRICTER))
      expect(await updateSeriesFor(OWNER, { id: seriesId, title: TITLE })).toHaveProperty('data')

      expect(ran()).toBe(true)
      const series = await seriesRow(seriesId)
      expect(series.title).toBe(TITLE)
      expect(shares(series)).toBe(STRICTER_SHARES)
    })

    // These two copy the series' blocks onto new rows or a weekday, so they are refused.
    it.each([
      ['a new time', { startMinutes: NEW_START_MINUTES }],
      [
        'a weekday’s first own blocks',
        {
          dayVariants: [{ weekday: weekdayOf(EDITED), details: RETEXTED }],
          dayVariantsSharedChanged: [],
        },
      ],
    ])('"Edit series" with %s writes nothing', async (_name, change) => {
      const seriesId = await seedSeries()
      const before = await seriesRow(seriesId)
      const startAt = (await sessionOn(seriesId, EDITED)).startAt
      const ran = justBefore(SERIES_UPDATE, () => setSeries(seriesId, { details: OFF }))
      expect(await updateSeriesFor(OWNER, { id: seriesId, ...change })).toHaveProperty('error')

      expect(ran()).toBe(true)
      expect(await seriesRow(seriesId)).toEqual({ ...before, details: OFF })
      expect((await sessionOn(seriesId, EDITED)).startAt).toEqual(startAt)
    })

    it('"All in series" keeps it unshared on the series and every session', async () => {
      const seriesId = await seedSeries()
      const ran = justBefore(SERIES_UPDATE, () =>
        updateSeriesFor(OWNER, { id: seriesId, details: OFF, detailsSharedChanged: ['n1'] }),
      )
      await allInSeries(seriesId, RETEXTED)

      expect(ran()).toBe(true)
      expect((await seriesRow(seriesId)).details).toEqual(RETEXTED_OFF)
      expect((await sessionOn(seriesId, EDITED)).details).toEqual(RETEXTED_OFF)
      expect((await sessionOn(seriesId, LATER)).details).toEqual(RETEXTED_OFF)
    })

    it('"All in series" gives the others the flag its session has by then', async () => {
      const own = [...FRIENDS.details, note('own', true)]
      const seriesId = await seedSeries({ byHand: { [EDITED]: { details: own } } })
      const { id } = await sessionOn(seriesId, EDITED)
      const ran = justBefore(SERIES_UPDATE, () =>
        db
          .update(events)
          .set({ details: [...FRIENDS.details, note('own', false)] })
          .where(eq(events.id, id)),
      )
      await allInSeries(seriesId, own)

      expect(ran()).toBe(true)
      expect(shares(await seriesRow(seriesId))).toBe(ON_SHARES)
      expect(await sharesOn(seriesId, [EDITED, LATER])).toEqual({
        [EDITED]: ON_SHARES,
        [LATER]: ON_SHARES,
      })
      expect((await sessionOn(seriesId, LATER)).details).toHaveLength(own.length)
    })
  })

  describe('"All in series"', () => {
    it.each([
      ['another session', LATER],
      ['its own session', EDITED],
    ])('leaves it unshared where %s had it off by hand', async (_name, byHand) => {
      const seriesId = await seedSeries({ byHand: { [byHand]: { details: OFF } } })
      await allInSeries(seriesId, RETEXTED)

      expect(shares(await seriesRow(seriesId))).toBe(ON_SHARES)
      expect(await sharesOn(seriesId, [EDITED, LATER, LATER + 1])).toEqual({
        [EDITED]: ON_SHARES,
        [LATER]: ON_SHARES,
        [LATER + 1]: ON_SHARES,
        [byHand]: OFF_SHARES,
      })
    })

    it('leaves another session’s own off when the save names one still shared', async () => {
      const seriesId = await seedSeries({
        byHand: { [EDITED]: { details: OFF }, [LATER]: { details: OFF } },
      })
      await allInSeries(seriesId, RETEXTED, ['n1'])

      expect(await sharesOn(seriesId, [EDITED, LATER, LATER + 1])).toEqual({
        [EDITED]: ON_SHARES,
        [LATER]: OFF_SHARES,
        [LATER + 1]: ON_SHARES,
      })
    })

    it('switches off none that is shared by now where the form still has it off', async () => {
      const seriesId = await seedSeries()
      const days = [PAST_DONE, EDITED, LATER]
      const before = await sharesOn(seriesId, days)
      await allInSeries(seriesId, OFF)

      expect(shares(await seriesRow(seriesId))).toBe(ON_SHARES)
      expect(await sharesOn(seriesId, days)).toEqual(before)
    })

    it('takes its session’s flag for one the series has not', async () => {
      const seriesId = await seedSeries({
        byHand: { [EDITED]: { details: [...FRIENDS.details, note('own', false)] } },
      })
      // One neither has is taken as sent.
      const added = note('new', true)
      await allInSeries(seriesId, [...FRIENDS.details, note('own', true), added])

      const saved = [...FRIENDS.details, note('own', false), added]
      expect((await seriesRow(seriesId)).details).toEqual(saved)
      expect((await sessionOn(seriesId, EDITED)).details).toEqual(saved)
      expect((await sessionOn(seriesId, LATER)).details).toEqual(saved)
    })

    it('leaves one the series has not off where a session has it off, beside one not named', async () => {
      const own = (shared: boolean) => note('own', shared)
      const seriesId = await seedSeries({
        byHand: {
          [EDITED]: { details: [...FRIENDS.details, own(false)] },
          [LATER]: { details: [...OFF, own(false)] },
          [LATER + 1]: { details: [...OFF, own(true)] },
        },
      })
      await allInSeries(seriesId, [...RETEXTED, own(true)], ['own'])

      const WITH_OWN = `${ON_SHARES} own`
      expect(shares(await seriesRow(seriesId))).toBe(WITH_OWN)
      expect(await sharesOn(seriesId, [EDITED, LATER, LATER + 1, LATER + 2])).toEqual({
        [EDITED]: WITH_OWN,
        [LATER]: OFF_SHARES,
        [LATER + 1]: `${OFF_SHARES} own`,
        [LATER + 2]: WITH_OWN,
      })
      expect((await sessionOn(seriesId, LATER)).details).toEqual([...RETEXTED_OFF, own(false)])
    })

    it('switches off no session’s own for one the series does not share', async () => {
      const opened = { details: [...FRIENDS.details] }
      const seriesId = await seedSeries({
        series: { details: OFF },
        byHand: { [EDITED]: opened, [LATER]: opened, [PAST_DONE]: opened },
      })
      await allInSeries(seriesId, RETEXTED)

      expect(shares(await seriesRow(seriesId))).toBe(OFF_SHARES)
      expect(await sharesOn(seriesId, [PAST_DONE, EDITED, LATER, LATER + 1])).toEqual({
        [PAST_DONE]: ON_SHARES,
        [EDITED]: ON_SHARES,
        [LATER]: ON_SHARES,
        [LATER + 1]: OFF_SHARES,
      })
    })
  })

  it.each([
    ['no weekday', []],
    ['another weekday', [{ weekday: weekdayOf(EDITED + 1), ids: ['n1'] }]],
  ])('"Edit series" naming %s shares nothing on this one', async (_name, changed) => {
    const seriesId = await seedSeries()
    const weekday = weekdayOf(EDITED)
    await setSeries(seriesId, { dayVariants: [{ weekday, details: OFF }] })
    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        dayVariants: [{ weekday, details: RETEXTED }],
        dayVariantsSharedChanged: changed,
      }),
    ).toHaveProperty('data')

    expect((await seriesRow(seriesId)).dayVariants).toEqual([{ weekday, details: RETEXTED_OFF }])
  })

  it('counts as loosened only where the save loosens it', async () => {
    const seriesId = await seedSeries({ series: { details: OFF } })
    for (const [changed, loosened] of [
      [[], false],
      [['n1'], true],
    ] as const) {
      const shown = await seriesRow(seriesId)
      expect(loosensSharing(shown, { details: RETEXTED, detailsSharedChanged: [...changed] })).toBe(
        loosened,
      )
      await allInSeries(seriesId, RETEXTED, [...changed])
      expect(shares(await seriesRow(seriesId))).toBe(loosened ? ON_SHARES : OFF_SHARES)
    }
  })
})
