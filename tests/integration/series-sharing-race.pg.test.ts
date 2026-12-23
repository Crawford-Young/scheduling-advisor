import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A session's sharing changed while a save of its series is on its way, and
// the row-by-row SQL of "All in series" beside the rule it follows
// (`keepHandCuts`), against a real Postgres (docs/agents/testing-and-qa.md,
// "Postgres integration tests"). Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import { keepHandCuts } from '@/lib/sharing-strictness'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  at,
  FRIENDS,
  NEW_HOUR,
  NEW_START_MINUTES,
  note,
  OWNER,
  resetOwner,
  seedSeries,
  seriesRow,
  sessionOn,
  sessionsOf,
  shares,
  sharesOn,
  weekdayOf,
} from './series-sharing-fixture'
import { justBefore, restoreFetch } from './support/race'

const EDITED = 3
const HAND = 10
/** One session per level, on days after the edited one. */
const FIRST_LEVEL_DAY = 5
const LEVELS: readonly Visibility[] = ['public', 'friends', 'busy', 'private']
const SERIES_ROW_UPDATE = 'update "event_series"'

beforeAll(resetOwner)
afterEach(restoreFetch)

async function change(
  seriesId: string,
  day: number,
  to: Partial<(typeof events)['$inferInsert']>,
): Promise<void> {
  const { id } = await sessionOn(seriesId, day)
  await db.update(events).set(to).where(eq(events.id, id))
}

describe('a rule change', () => {
  const save = (seriesId: string) =>
    updateSeriesFor(OWNER, { id: seriesId, startMinutes: NEW_START_MINUTES })

  it.each([
    ['its level', { visibility: 'private' as const }, 'private location description n1 n2'],
    [
      'a block',
      { details: [note('n1', false), note('n2', true)] },
      'friends location description n2',
    ],
  ])(
    'writes nothing when a session changed %s after it was read, and keeps it on the next save',
    async (_, to, kept) => {
      const seriesId = await seedSeries()
      const series = await seriesRow(seriesId)
      const ran = justBefore(SERIES_ROW_UPDATE, () => change(seriesId, HAND, to))

      expect(await save(seriesId)).toEqual({
        error: expect.stringContaining('Save again to retry'),
      })

      expect(ran()).toBe(true)
      expect(await seriesRow(seriesId)).toEqual(series)
      expect(await sharesOn(seriesId, [HAND])).toEqual({ [HAND]: kept })

      expect(await save(seriesId)).toHaveProperty('data')
      expect((await sessionOn(seriesId, HAND)).startAt).toEqual(at(HAND, NEW_HOUR))
      expect(await sharesOn(seriesId, [HAND])).toEqual({ [HAND]: kept })
    },
  )

  it('goes through beside a change that is not to the sharing', async () => {
    const seriesId = await seedSeries({ byHand: { [HAND]: { visibility: 'private' } } })
    const ran = justBefore(SERIES_ROW_UPDATE, () =>
      change(seriesId, HAND, { title: 'Night walk', updatedAt: new Date() }),
    )

    expect(await save(seriesId)).toHaveProperty('data')

    expect(ran()).toBe(true)
    expect(shares(await sessionOn(seriesId, HAND))).toBe('private location description n1 n2')
  })

  it('goes through beside a session added after the read', async () => {
    const seriesId = await seedSeries()
    const hand = await sessionOn(seriesId, HAND)
    let addedId = ''
    const ran = justBefore(SERIES_ROW_UPDATE, async () => {
      const startAt = new Date(hand.startAt!.getTime() + 60_000)
      const [added] = await db
        .insert(events)
        .values({ ...hand, id: undefined, startAt })
        .returning({ id: events.id })
      addedId = added!.id
    })

    expect(await save(seriesId)).toHaveProperty('data')

    expect(ran()).toBe(true)
    expect((await sessionsOf(seriesId)).map(({ id }) => id)).not.toContain(addedId)
  })

  /** The series' own blocks written while the save is on its way. */
  const rewrite = (seriesId: string, details: DetailBlock[]) =>
    db.update(eventSeries).set({ details }).where(eq(eventSeries.id, seriesId))

  it.each([
    ['a block switched off', [note('n1', false), note('n2', true)]],
    ['a block removed', [note('n1', true)]],
    ['a block added', [note('n1', true), note('n2', true), note('n3', false)]],
    ['new text in a block', [{ ...note('n1', true), text: 'New text' }, note('n2', true)]],
  ])('writes nothing when the series had %s after it was read', async (_, details) => {
    const seriesId = await seedSeries()
    const before = await sessionsOf(seriesId)
    const ran = justBefore(SERIES_ROW_UPDATE, () => rewrite(seriesId, details))

    expect(await save(seriesId)).toEqual({
      error: expect.stringContaining('Save again to retry'),
    })

    expect(ran()).toBe(true)
    expect(await seriesRow(seriesId)).toMatchObject({ details })
    expect(await sessionsOf(seriesId)).toEqual(before)
  })

  /** The exercise block, its one item held `holdSec` long. */
  const exercise = (holdSec: number, shared: boolean): DetailBlock => ({
    id: 'ex',
    kind: 'exercise',
    shared,
    plan: {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: [
            { id: 'plank', name: 'Plank', dose: { kind: 'hold', holds: 3, holdSec }, cues: [] },
          ],
        },
      ],
    },
  })

  it.each([
    ['the series', rewrite],
    [
      'a session',
      (seriesId: string, details: DetailBlock[]) => change(seriesId, HAND, { details }),
    ],
  ])('goes through beside a stepped plan of %s, not beside its block unshared', async (_, step) => {
    const seriesId = await seedSeries({ series: { details: [exercise(30, true)] } })
    const stepped = justBefore(SERIES_ROW_UPDATE, () => step(seriesId, [exercise(33, true)]))
    expect(await save(seriesId)).toHaveProperty('data')
    expect(stepped()).toBe(true)
    restoreFetch()

    const cut = justBefore(SERIES_ROW_UPDATE, () => step(seriesId, [exercise(33, false)]))
    expect(
      await updateSeriesFor(OWNER, { id: seriesId, startMinutes: NEW_START_MINUTES + 60 }),
    ).toEqual({ error: expect.stringContaining('Save again to retry') })
    expect(cut()).toBe(true)
    expect(await seriesRow(seriesId)).toMatchObject({ startMinutes: NEW_START_MINUTES })
  })

  it('that writes the blocks too writes nothing over ones changed meanwhile', async () => {
    const seriesId = await seedSeries({ series: { details: [exercise(30, true)] } })
    const details = [exercise(33, true)]
    const ran = justBefore(SERIES_ROW_UPDATE, () => rewrite(seriesId, details))

    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        startMinutes: NEW_START_MINUTES,
        details: [exercise(30, true)],
      }),
    ).toEqual({ error: expect.stringContaining('Save again to retry') })

    expect(ran()).toBe(true)
    expect(await seriesRow(seriesId)).toMatchObject({ details })
  })
})

describe('"All in series"', () => {
  it('leaves a session made stricter while the save was on its way', async () => {
    const seriesId = await seedSeries()
    const { id: eventId } = await sessionOn(seriesId, EDITED)
    const ran = justBefore(SERIES_ROW_UPDATE, () =>
      change(seriesId, HAND, { visibility: 'private' }),
    )

    expect(
      await updateSeriesOccurrencesFor(OWNER, { eventId, fields: { visibility: 'public' } }),
    ).toHaveProperty('data')

    expect(ran()).toBe(true)
    expect((await sessionOn(seriesId, HAND)).visibility).toBe('private')
  })

  it.each(LEVELS.flatMap((before) => LEVELS.map((sent) => ({ before, sent }))))(
    'every level against a series going from $before to $sent, as `keepHandCuts` has it',
    async ({ before, sent }) => {
      const days = LEVELS.map((visibility, i) => ({ visibility, day: FIRST_LEVEL_DAY + i }))
      const seriesId = await seedSeries({
        series: { visibility: before },
        byHand: Object.fromEntries(days.map(({ visibility, day }) => [day, { visibility }])),
      })
      const { id: eventId } = await sessionOn(seriesId, EDITED)

      expect(
        await updateSeriesOccurrencesFor(OWNER, { eventId, fields: { visibility: sent } }),
      ).toHaveProperty('data')

      const rows = await sessionsOf(seriesId)
      for (const { visibility, day } of days) {
        const { visibility: expected } = keepHandCuts(
          { ...FRIENDS, visibility },
          { ...FRIENDS, visibility: before },
          { ...FRIENDS, visibility: sent },
        )
        const start = at(day, 22).getTime()
        const row = rows.find(({ startAt }) => startAt?.getTime() === start)
        expect(row?.visibility, `a ${visibility} session`).toBe(expected)
      }
    },
  )

  it('a block switched off reaches the weekday that has it among its own blocks', async () => {
    const seriesId = await seedSeries()
    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        dayVariants: [{ weekday: weekdayOf(HAND), details: [note('n1', true), note('w1', true)] }],
        startMinutes: NEW_START_MINUTES,
      }),
    ).toHaveProperty('data')
    const { id: eventId } = await sessionOn(seriesId, EDITED + 1)

    expect(
      await updateSeriesOccurrencesFor(OWNER, {
        eventId,
        fields: { details: [note('n1', false), note('n2', true)] },
      }),
    ).toHaveProperty('data')

    expect(await sharesOn(seriesId, [HAND, HAND + 1])).toEqual({
      [HAND]: 'friends location description w1',
      [HAND + 1]: 'friends location description n2',
    })
  })
})
