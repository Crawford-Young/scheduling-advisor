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

  /** One exercise per kind of dose. */
  const SETS = { kind: 'sets', sets: 3, repsMin: 8, repsMax: 10, restSec: 60, weight: '20 lb' }
  const HOLD = { kind: 'hold', holds: 3, holdSec: 30, restSec: 20 }
  const RUN = { kind: 'duration', minutes: 20, effort: 'easy' }
  const SPRINTS = { kind: 'intervals', rounds: 6, workSec: 30, restSec: 30 }
  const CIRCUIT = { kind: 'circuit', rounds: 3, parts: [{ id: 'p', name: 'Part', dose: HOLD }] }
  const itemOf = (dose: object, over: object = {}) => ({
    id: 'one',
    name: 'One',
    dose,
    cues: ['Breathe'],
    ...over,
  })
  const TWO = itemOf(HOLD, { id: 'two', name: 'Two' })
  const planOf = (items: readonly object[], route: object = {}): DetailBlock[] => [
    note('n1', true),
    {
      id: 'ex',
      kind: 'exercise',
      shared: true,
      plan: { routes: [{ id: 'main', name: 'Main', items, ...route }] },
    } as unknown as DetailBlock,
  ]

  const TARGETS = [
    { where: 'the series', write: rewrite },
    {
      where: 'a session',
      write: (seriesId: string, details: DetailBlock[]) => change(seriesId, HAND, { details }),
    },
  ]
  const STEPS = [
    ['a weight', planOf([itemOf(SETS)]), planOf([itemOf({ ...SETS, weight: '22.5 lb' })])],
    [
      'a first weight',
      planOf([itemOf({ ...SETS, weight: undefined })]),
      planOf([itemOf({ ...SETS, weight: '20 lb' })]),
    ],
    ['the length of a hold', planOf([itemOf(HOLD)]), planOf([itemOf({ ...HOLD, holdSec: 33 })])],
    ['the minutes of a run', planOf([itemOf(RUN)]), planOf([itemOf({ ...RUN, minutes: 22 })])],
    [
      'the rounds of intervals',
      planOf([itemOf(SPRINTS)]),
      planOf([itemOf({ ...SPRINTS, rounds: 7 })]),
    ],
    [
      'the mark of a hand-set dose',
      planOf([itemOf(HOLD, { edited: true })]),
      planOf([itemOf({ ...HOLD, holdSec: 33 })]),
    ],
  ] as const
  const EDITS = [
    ['an exercise added', planOf([itemOf(HOLD)]), planOf([itemOf(HOLD), TWO])],
    ['an exercise removed', planOf([itemOf(HOLD), TWO]), planOf([itemOf(HOLD)])],
    ['the exercises in another order', planOf([itemOf(HOLD), TWO]), planOf([TWO, itemOf(HOLD)])],
    ['another name', planOf([itemOf(HOLD)]), planOf([itemOf(HOLD, { name: 'Other' })])],
    ['another move', planOf([itemOf(SETS)]), planOf([itemOf(SETS, { variant: 'Incline' })])],
    ['other cues', planOf([itemOf(HOLD)]), planOf([itemOf(HOLD, { cues: ['Slowly'] })])],
    ['more sets', planOf([itemOf(SETS)]), planOf([itemOf({ ...SETS, sets: 4 })])],
    ['more reps', planOf([itemOf(SETS)]), planOf([itemOf({ ...SETS, repsMax: 12 })])],
    ['another rest', planOf([itemOf(HOLD)]), planOf([itemOf({ ...HOLD, restSec: 40 })])],
    ['more holds', planOf([itemOf(HOLD)]), planOf([itemOf({ ...HOLD, holds: 4 })])],
    ['another effort', planOf([itemOf(RUN)]), planOf([itemOf({ ...RUN, effort: 'hard' })])],
    ['a longer sprint', planOf([itemOf(SPRINTS)]), planOf([itemOf({ ...SPRINTS, workSec: 40 })])],
    ['another kind of dose', planOf([itemOf(HOLD)]), planOf([itemOf(RUN)])],
    [
      'more rounds of a circuit',
      planOf([itemOf(CIRCUIT)]),
      planOf([itemOf({ ...CIRCUIT, rounds: 4 })]),
    ],
    ['another route name', planOf([TWO]), planOf([TWO], { name: 'Other' })],
  ] as const

  describe.each(TARGETS)('beside the plan of $where changed after it was read', ({ write }) => {
    it.each(STEPS)('goes through when a check-in may step it: %s', async (_, details, to) => {
      const seriesId = await seedSeries({ series: { details } })
      const ran = justBefore(SERIES_ROW_UPDATE, () => write(seriesId, to))

      expect(await save(seriesId)).toHaveProperty('data')

      expect(ran()).toBe(true)
      expect((await sessionOn(seriesId, HAND)).startAt).toEqual(at(HAND, NEW_HOUR))
    })

    it.each(EDITS)('writes nothing when only a person changes it: %s', async (_, details, to) => {
      const seriesId = await seedSeries({ series: { details } })
      let written: unknown
      const read = async () => [await seriesRow(seriesId), await sessionsOf(seriesId)]
      const ran = justBefore(SERIES_ROW_UPDATE, async () => {
        await write(seriesId, to)
        written = await read()
      })

      expect(await save(seriesId)).toEqual({
        error: expect.stringContaining('Save again to retry'),
      })

      expect(ran()).toBe(true)
      expect(await read()).toEqual(written)
    })
  })

  // A list no form can write any more. It reads as empty, and stops no save.
  describe.each(TARGETS)('with a list on $where that does not read', ({ write }) => {
    it.each([
      ['an object', {}],
      ['a text', 'x'],
      ['a number in a list', [1]],
      ['a null in a list', [null]],
      ['an exercise beside a number', [exercise(30, true), 1]],
      ['an exercise with no plan', [{ id: 'ex', kind: 'exercise', shared: true }]],
      ['an exercise with a plan of text', [{ ...exercise(30, true), plan: 'x' }]],
      ['routes that are no list', [{ ...exercise(30, true), plan: { routes: {} } }]],
      ['a null for an item', [{ ...exercise(30, true), plan: { routes: [{ items: [null] }] } }]],
      [
        'a null for a dose',
        [{ ...exercise(30, true), plan: { routes: [{ items: [{ dose: null }] }] } }],
      ],
    ])('goes through: %s', async (_, stored) => {
      const seriesId = await seedSeries()
      await write(seriesId, stored as unknown as DetailBlock[])

      expect(await save(seriesId)).toHaveProperty('data')

      expect((await sessionOn(seriesId, HAND)).startAt).toEqual(at(HAND, NEW_HOUR))
    })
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
