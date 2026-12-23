import { beforeAll, describe, expect, it, vi } from 'vitest'

// What an edit form sends when only its title changed, saved on a series whose
// sharing was made stricter after the form opened, against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"). The payloads
// come from the client's own helpers. Only `next/cache` and `server-only` are
// mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import {
  changedDetails,
  changedSharing,
  sharedChanges,
  sharingSeed,
  type SharingSeed,
} from '@/lib/changed-sharing'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { seriesScopeEdit } from '@/lib/series-scope-edit'
import { updateEventFor } from '@/server/core/events'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  note,
  OWNER,
  resetOwner,
  seedSeries,
  seriesRow,
  sessionOn,
  shares,
  sharesOn,
  weekdayOf,
} from './series-sharing-fixture'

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
