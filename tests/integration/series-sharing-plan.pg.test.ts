import { beforeAll, describe, expect, it, vi } from 'vitest'

// "All in series" from a session whose plan the person did not touch, and what
// each session then shares, against a real Postgres (docs/agents/testing-and-qa.md,
// "Postgres integration tests"). Every session keeps its own plan; the Shared of
// that plan follows the same rules as any other block's. Only `next/cache` and
// `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import {
  MAX_DETAIL_BLOCKS,
  detailBlocksSchema,
  type DetailBlock,
  type ExerciseBlock,
} from '@/lib/schemas/detail-blocks'
import type { SeriesOccurrenceFields } from '@/lib/schemas/event-bulk'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  note,
  OWNER,
  PAST,
  PAST_DONE,
  resetOwner,
  seedSeries,
  seriesRow,
  sessionOn,
  shares,
} from './series-sharing-fixture'

const EDITED = 3
const HAND = 10
const OPENED = 17
const PLAIN = 24
/** The seconds each plan holds: the series', the edited session's, and two sessions' own. */
const SERIES_HOLD = 40
const EDITED_HOLD = 30
const HAND_HOLD = 45
const OPENED_HOLD = 50

beforeAll(resetOwner)

function plan(holdSec: number, shared: boolean, id = 'ex'): ExerciseBlock {
  const dose = { kind: 'hold' as const, holds: 3, holdSec }
  const items = [{ id: 'plank', name: 'Plank', dose, cues: ['Brace'] }]
  return { id, kind: 'exercise', shared, plan: { routes: [{ id: 'main', name: 'Main', items }] } }
}

/** Saves `fields` from the edited session's dialog as "All in series", the upcoming sessions shared too. */
async function saveAll(seriesId: string, fields: SeriesOccurrenceFields): Promise<void> {
  const edited = await sessionOn(seriesId, EDITED)
  expect(
    await updateSeriesOccurrencesFor(OWNER, {
      eventId: edited.id,
      fields,
      upcomingSharing: 'share',
    }),
  ).toHaveProperty('data')
}

async function detailsOn(seriesId: string, days: readonly number[]) {
  const stored: Record<number, readonly DetailBlock[]> = {}
  for (const day of days) stored[day] = (await sessionOn(seriesId, day)).details
  return stored
}

describe('a list with no plan, from a session that has none', () => {
  it('sent empty: clears all but a session’s own plan, and everything where there is none', async () => {
    const seriesId = await seedSeries({
      series: { details: [note('n1', true)] },
      byHand: {
        [HAND]: { details: [note('n1', false), plan(HAND_HOLD, false)] },
        [OPENED]: { details: [plan(OPENED_HOLD, true), note('n1', true)] },
      },
    })

    await saveAll(seriesId, { details: [], detailsSharedChanged: [] })

    expect(await detailsOn(seriesId, [EDITED, HAND, OPENED, PLAIN])).toEqual({
      [EDITED]: [],
      [HAND]: [plan(HAND_HOLD, false)],
      [OPENED]: [plan(OPENED_HOLD, true)],
      [PLAIN]: [],
    })
    expect((await seriesRow(seriesId)).details).toEqual([])
  })

  it('with shares the series never had on: as sent everywhere, beside a plan that stays as it was', async () => {
    const seriesId = await seedSeries({
      series: { locationVisible: false, descriptionVisible: false, details: [] },
      byHand: {
        [HAND]: { visibility: 'private', details: [plan(HAND_HOLD, false)] },
        [OPENED]: { visibility: 'public' },
      },
    })

    await saveAll(seriesId, {
      visibility: 'private',
      locationVisible: true,
      descriptionVisible: true,
      details: [note('n1', true)],
    })

    expect(await detailsOn(seriesId, [EDITED, HAND, OPENED, PLAIN])).toEqual({
      [EDITED]: [note('n1', true)],
      [HAND]: [note('n1', true), plan(HAND_HOLD, false)],
      [OPENED]: [note('n1', true)],
      [PLAIN]: [note('n1', true)],
    })
    for (const day of [EDITED, HAND, OPENED, PLAIN]) {
      expect(shares(await sessionOn(seriesId, day))).toBe('private location description n1')
    }
  })

  it('a session stricter than the series in every part is no looser after the save', async () => {
    const strict = {
      visibility: 'private' as const,
      locationVisible: false,
      descriptionVisible: false,
      details: [note('n1', false), plan(HAND_HOLD, false)],
    }
    const seriesId = await seedSeries({
      series: { details: [note('n1', true)] },
      byHand: { [HAND]: strict },
    })
    const sharing = {
      visibility: 'public',
      locationVisible: true,
      descriptionVisible: true,
    } as const

    await saveAll(seriesId, { ...sharing, details: [note('n1', true)] })
    expect(await sessionOn(seriesId, HAND)).toMatchObject(strict)

    await saveAll(seriesId, { ...sharing, details: [] })
    expect(await sessionOn(seriesId, HAND)).toMatchObject({
      ...strict,
      details: [plan(HAND_HOLD, false)],
    })
  })
})

describe('the Shared of an untouched plan', () => {
  it('switched on: reaches the series and every upcoming session, each on its own plan', async () => {
    const seriesId = await seedSeries({
      series: { details: [note('n1', true), plan(SERIES_HOLD, false)] },
      byHand: {
        [EDITED]: { details: [note('n1', true), plan(EDITED_HOLD, false)] },
        [HAND]: { details: [note('n1', true), plan(HAND_HOLD, false)] },
      },
    })

    await saveAll(seriesId, {
      details: [note('n1', true), plan(EDITED_HOLD, true)],
      detailsSharedChanged: ['ex'],
    })

    expect((await seriesRow(seriesId)).details).toEqual([note('n1', true), plan(SERIES_HOLD, true)])
    expect(await detailsOn(seriesId, [PAST, PAST_DONE, EDITED, HAND, PLAIN])).toEqual({
      [PAST]: [note('n1', true), plan(SERIES_HOLD, false)],
      [PAST_DONE]: [note('n1', true), plan(SERIES_HOLD, false)],
      [EDITED]: [note('n1', true), plan(EDITED_HOLD, true)],
      [HAND]: [note('n1', true), plan(HAND_HOLD, true)],
      [PLAIN]: [note('n1', true), plan(SERIES_HOLD, true)],
    })
  })

  it('switched off: reaches every session, past and opened-up ones too, each on its own plan', async () => {
    const seriesId = await seedSeries({
      series: { details: [plan(SERIES_HOLD, true)] },
      byHand: {
        [EDITED]: { details: [plan(EDITED_HOLD, true)] },
        [OPENED]: { details: [plan(OPENED_HOLD, true)] },
      },
    })

    await saveAll(seriesId, {
      details: [plan(EDITED_HOLD, false)],
      detailsSharedChanged: ['ex'],
    })

    expect((await seriesRow(seriesId)).details).toEqual([plan(SERIES_HOLD, false)])
    expect(await detailsOn(seriesId, [PAST, PAST_DONE, EDITED, OPENED, PLAIN])).toEqual({
      [PAST]: [plan(SERIES_HOLD, false)],
      [PAST_DONE]: [plan(SERIES_HOLD, false)],
      [EDITED]: [plan(EDITED_HOLD, false)],
      [OPENED]: [plan(OPENED_HOLD, false)],
      [PLAIN]: [plan(SERIES_HOLD, false)],
    })
  })

  it('on for the series before: a session that has it off by hand keeps it off', async () => {
    const seriesId = await seedSeries({
      series: { details: [plan(SERIES_HOLD, true)] },
      byHand: {
        [EDITED]: { details: [plan(EDITED_HOLD, false)] },
        [HAND]: { details: [plan(HAND_HOLD, false)] },
      },
    })

    await saveAll(seriesId, { details: [plan(EDITED_HOLD, true)], detailsSharedChanged: ['ex'] })

    expect(await detailsOn(seriesId, [EDITED, HAND, PLAIN])).toEqual({
      [EDITED]: [plan(EDITED_HOLD, true)],
      [HAND]: [plan(HAND_HOLD, false)],
      [PLAIN]: [plan(SERIES_HOLD, true)],
    })
  })

  it('sent off where the series and the edited session had it off: an opened-up session follows', async () => {
    const seriesId = await seedSeries({
      series: { details: [plan(SERIES_HOLD, false)] },
      byHand: { [OPENED]: { details: [plan(OPENED_HOLD, true)] } },
    })

    await saveAll(seriesId, { details: [note('n1', false), plan(SERIES_HOLD, false)] })

    expect((await sessionOn(seriesId, OPENED)).details).toEqual([
      note('n1', false),
      plan(OPENED_HOLD, false),
    ])
  })

  it('on a plan under another id: goes off with the sent one, and never on with it', async () => {
    const seriesId = await seedSeries({
      series: { details: [plan(SERIES_HOLD, false)] },
      byHand: {
        [HAND]: { details: [plan(HAND_HOLD, false, 'own')] },
        [OPENED]: { details: [plan(OPENED_HOLD, true, 'own')] },
      },
    })

    await saveAll(seriesId, { details: [plan(SERIES_HOLD, true)], detailsSharedChanged: ['ex'] })
    expect(await detailsOn(seriesId, [HAND, OPENED])).toEqual({
      [HAND]: [plan(HAND_HOLD, false, 'own')],
      [OPENED]: [plan(OPENED_HOLD, true, 'own')],
    })

    await saveAll(seriesId, { details: [plan(SERIES_HOLD, false)], detailsSharedChanged: ['ex'] })
    expect(await detailsOn(seriesId, [HAND, OPENED])).toEqual({
      [HAND]: [plan(HAND_HOLD, false, 'own')],
      [OPENED]: [plan(OPENED_HOLD, false, 'own')],
    })
  })
})

describe('a session whose own plan does not fit beside the sent blocks', () => {
  /** The most notes a list can hold: `n0` switched off, the rest shared. */
  const full: DetailBlock[] = Array.from({ length: MAX_DETAIL_BLOCKS }, (_, index) =>
    note(`n${index}`, index > 0),
  )

  it('keeps its list, with the shares the save switched off gone off in it', async () => {
    const own = [note('n0', true), note('n1', true), plan(OPENED_HOLD, true)]
    const strict = [note('n0', false), note('n1', false), plan(HAND_HOLD, false)]
    const seriesId = await seedSeries({
      series: { details: [note('n0', false), note('n1', true)] },
      byHand: { [HAND]: { details: strict }, [OPENED]: { details: own } },
    })

    await saveAll(seriesId, { details: full, detailsSharedChanged: ['n0'] })

    expect(await detailsOn(seriesId, [EDITED, HAND, OPENED, PLAIN])).toEqual({
      [EDITED]: full,
      [HAND]: strict,
      [OPENED]: [note('n0', false), note('n1', true), plan(OPENED_HOLD, true)],
      [PLAIN]: full,
    })
    for (const day of [HAND, OPENED]) {
      const { details } = await sessionOn(seriesId, day)
      expect(detailBlocksSchema.safeParse(details).success).toBe(true)
    }
  })
})
