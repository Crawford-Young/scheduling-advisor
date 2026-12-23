import { beforeAll, describe, expect, it, vi } from 'vitest'

// What an edit form sends when only its title changed, saved on a series whose
// sharing was made stricter after the form opened, against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"). The payloads
// come from the client's own helpers. Only `next/cache` and `server-only` are
// mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { changedSharing, sharingSeed, type SharingSeed } from '@/lib/changed-sharing'
import { seriesScopeEdit } from '@/lib/series-scope-edit'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  OWNER,
  resetOwner,
  seedSeries,
  seriesRow,
  sessionOn,
  shares,
  sharesOn,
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
    const seeded = { fixed: opened.fixed, ...sharingSeed(opened) }
    const values = {
      title: TITLE,
      startAt: opened.startAt!.toISOString(),
      endAt: opened.endAt!.toISOString(),
      allDay: opened.allDay,
      color: opened.color,
      location: opened.location,
      description: opened.description,
      ...seeded,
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
