import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// A session's sharing changed while a save of its series is on its way, and
// the row-by-row SQL of "All in series" beside the rule it follows
// (`keepHandCuts`), against a real Postgres (docs/agents/testing-and-qa.md,
// "Postgres integration tests"). Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq, sql } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import { SERIES_CHANGED } from '@/lib/refusals'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import { isStricter, keepHandCuts } from '@/lib/sharing-strictness'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import {
  at,
  dayOf,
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
  START_HOUR,
  weekdayOf,
} from './series-sharing-fixture'
import { HOLD_STATEMENT, holdAfter, justBefore, restoreFetch } from './support/race'

const EDITED = 3
const HAND = 10
/** One session per level, on days after the edited one. */
const FIRST_LEVEL_DAY = 5
const LEVELS: readonly Visibility[] = ['public', 'friends', 'busy', 'private']
const DAYS_PER_WEEK = 7
/** What a session shares when no one changed it. */
const ALL = 'friends location description n1 n2'
const SERIES_ROW_UPDATE = 'update "event_series"'
/** An offset: a zone the app reads and Postgres refuses, as a series may still store one. */
const REFUSED_ZONE = '-0500'
const HELD_POLL = { timeout: 5000, interval: 20 }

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
        error: SERIES_CHANGED,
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
      error: SERIES_CHANGED,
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
    ).toEqual({ error: SERIES_CHANGED })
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
        error: SERIES_CHANGED,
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
    ).toEqual({ error: SERIES_CHANGED })

    expect(ran()).toBe(true)
    expect(await seriesRow(seriesId)).toMatchObject({ details })
  })
})

describe('a session that moves while a rule change is on its way', () => {
  const RETRY = { error: expect.stringContaining('Save again to retry') }
  /** The day after `HAND`, and one the series has no session near. */
  const OTHER = HAND + 1
  const FAR = HAND + 3

  const on = (...days: readonly number[]) => ({
    freq: 'weekly' as const,
    weekdays: days.map(weekdayOf).toSorted((a, b) => a - b),
  })

  /** The series on the weekdays of `days`, with no session left on `HAND` itself. */
  async function seedWeekly(...days: readonly number[]): Promise<string> {
    const seriesId = await seedSeries()
    expect(await updateSeriesFor(OWNER, { id: seriesId, ...on(...days) })).toHaveProperty('data')
    return seriesId
  }

  /** The session on `from` moved to `to` at the series' own time, and set as `values` say. */
  async function move(
    seriesId: string,
    [from, to]: readonly [number, number],
    values: Partial<(typeof events)['$inferInsert']> = {},
  ): Promise<void> {
    await change(seriesId, from, {
      startAt: at(to, START_HOUR),
      endAt: at(to, START_HOUR + 1),
      ...values,
    })
  }

  async function emptyDay(seriesId: string, day: number): Promise<void> {
    await db.delete(events).where(eq(events.id, (await sessionOn(seriesId, day)).id))
  }

  /**
   * Saves the series with `fields` while `moved` lands after its reads, and
   * answers what the save did, with the rows as `moved` left them.
   */
  async function raced(
    seriesId: string,
    fields: Record<string, unknown>,
    moved: () => Promise<unknown>,
  ) {
    const read = async () => ({
      series: await seriesRow(seriesId),
      rows: await sessionsOf(seriesId),
    })
    let left: Awaited<ReturnType<typeof read>> | undefined
    const ran = justBefore(SERIES_ROW_UPDATE, async () => {
      await moved()
      left = await read()
    })
    const answer = await updateSeriesFor(OWNER, { id: seriesId, ...fields })
    expect(ran()).toBe(true)
    return { answer, left, stored: await read() }
  }

  it.each([
    ['private', { visibility: 'private' as const }, 'private location description n1 n2'],
    ['without its location', { locationVisible: false }, 'friends description n1 n2'],
    ['without its description', { descriptionVisible: false }, 'friends location n1 n2'],
    [
      'with a block unshared',
      { details: [note('n1', false), note('n2', true)] },
      'friends location description n2',
    ],
    [
      'with a block that has no Shared',
      { details: [{ id: 'n1', kind: 'note', text: 'Text n1' }, note('n2', true)] as DetailBlock[] },
      'friends location description n2',
    ],
  ])('onto a planned day, %s: writes nothing, and the next save keeps it', async (_, to, kept) => {
    const seriesId = await seedWeekly(HAND, OTHER)
    await emptyDay(seriesId, HAND)

    const { answer, left, stored } = await raced(seriesId, on(HAND), () =>
      move(seriesId, [OTHER, HAND], to),
    )

    expect(answer).toEqual({ error: SERIES_CHANGED })
    expect(stored).toEqual(left)
    expect(await sharesOn(seriesId, [HAND])).toEqual({ [HAND]: kept })

    expect(await updateSeriesFor(OWNER, { id: seriesId, ...on(HAND) })).toHaveProperty('data')
    expect(await sharesOn(seriesId, [HAND])).toEqual({ [HAND]: kept })
  })

  it('onto a planned day that still has its own session: writes nothing', async () => {
    const seriesId = await seedWeekly(HAND, OTHER)

    const { answer, left, stored } = await raced(seriesId, on(HAND), () =>
      move(seriesId, [OTHER, HAND], { visibility: 'private' }),
    )

    expect(answer).toEqual({ error: SERIES_CHANGED })
    expect(stored).toEqual(left)
  })

  it('from one planned day to another, private before: writes nothing', async () => {
    const seriesId = await seedWeekly(HAND, OTHER)
    await emptyDay(seriesId, HAND)
    await change(seriesId, OTHER, { visibility: 'private' })

    const { answer, left, stored } = await raced(seriesId, { durationMin: 45 }, () =>
      move(seriesId, [OTHER, HAND]),
    )

    expect(answer).toEqual({ error: SERIES_CHANGED })
    expect(stored).toEqual(left)
  })

  it('onto a new weekday, where the series had no session: writes nothing', async () => {
    const seriesId = await seedWeekly(HAND)

    const { answer, left, stored } = await raced(seriesId, on(FAR), () =>
      move(seriesId, [HAND, FAR], { visibility: 'private' }),
    )

    expect(answer).toEqual({ error: SERIES_CHANGED })
    expect(stored).toEqual(left)
  })

  it('a private session added on a planned day meanwhile: writes nothing', async () => {
    const seriesId = await seedWeekly(HAND, OTHER)
    const own = await sessionOn(seriesId, HAND)
    await emptyDay(seriesId, HAND)

    const { answer, left, stored } = await raced(seriesId, on(HAND), () =>
      db.insert(events).values({ ...own, id: undefined, visibility: 'private' }),
    )

    expect(answer).toEqual({ error: SERIES_CHANGED })
    expect(stored).toEqual(left)
  })

  it('onto the weekday "Every <Weekday>" rebuilds: writes nothing', async () => {
    const seriesId = await seedWeekly(HAND, OTHER)
    await emptyDay(seriesId, HAND)
    const nextWeek = await sessionOn(seriesId, HAND + DAYS_PER_WEEK)
    let left: unknown
    const ran = justBefore(SERIES_ROW_UPDATE, async () => {
      await move(seriesId, [OTHER, HAND], { visibility: 'private' })
      left = await sessionsOf(seriesId)
    })

    expect(
      await updateSeriesDayFor(OWNER, {
        eventId: nextWeek.id,
        startAt: at(HAND + DAYS_PER_WEEK, NEW_HOUR).toISOString(),
        endAt: at(HAND + DAYS_PER_WEEK, NEW_HOUR + 1).toISOString(),
      }),
    ).toEqual(RETRY)

    expect(ran()).toBe(true)
    expect(await sessionsOf(seriesId)).toEqual(left)
  })

  describe('while "Every <Weekday>" waits for a session of its weekday', () => {
    /** In the order the save locks them. */
    const FIRST_ID = '5a000000-0000-4000-8000-000000001201'
    const SECOND_ID = '5a000000-0000-4000-8000-000000001202'

    /**
     * Saves the weekday of `HAND`, whose session there another transaction holds.
     * Once the save waits for it, that transaction moves the session on `from` to
     * `to`, private, and ends. Answers the save, with the rows as they were left.
     */
    async function heldAndMoved(seriesId: string, from: number, to: number) {
      await change(seriesId, HAND, { id: FIRST_ID })
      await change(seriesId, OTHER, { id: SECOND_ID })
      const nextWeek = await sessionOn(seriesId, HAND + DAYS_PER_WEEK)
      const { refused } = holdAfter('select "id"', () => true)
      const holding = db
        .batch([
          db.select({ id: events.id }).from(events).where(eq(events.id, FIRST_ID)).for('update'),
          db
            .update(events)
            .set({
              startAt: at(to, START_HOUR),
              endAt: at(to, START_HOUR + 1),
              visibility: 'private',
            })
            .where(eq(events.id, from === HAND ? FIRST_ID : SECOND_ID)),
        ])
        .then(() => sessionsOf(seriesId))
      await vi.waitUntil(async () => {
        const { rows } = await db.execute(
          sql`select 1 from pg_stat_activity where datname = current_database() and pid <> pg_backend_pid() and state = 'active' and starts_with(ltrim(query), ${HOLD_STATEMENT})`,
        )
        return rows.length > 0
      }, HELD_POLL)

      const [answer] = await Promise.all([
        updateSeriesDayFor(OWNER, {
          eventId: nextWeek.id,
          startAt: at(HAND + DAYS_PER_WEEK, NEW_HOUR).toISOString(),
          endAt: at(HAND + DAYS_PER_WEEK, NEW_HOUR + 1).toISOString(),
        }),
        holding,
      ])
      return { answer, refused }
    }

    it('one from another weekday moves onto it, private: writes nothing', async () => {
      const seriesId = await seedWeekly(HAND, OTHER)
      const series = await seriesRow(seriesId)
      const before = await sessionsOf(seriesId)

      const { answer, refused } = await heldAndMoved(seriesId, OTHER, HAND)

      expect(answer).toEqual(RETRY)
      // The check's own refusal, not a deadlock.
      expect(refused).toEqual(['22012'])
      expect(await seriesRow(seriesId)).toEqual(series)
      const stored = await sessionsOf(seriesId)
      expect(stored).toHaveLength(before.length)
      const moved = stored.find(({ id }) => id === SECOND_ID)
      expect(moved).toMatchObject({ startAt: at(HAND, START_HOUR), visibility: 'private' })
    })

    it.each([
      ['one from another weekday moves to a third', OTHER, FAR, SECOND_ID],
      ['its own session moves to another weekday', HAND, FAR, FIRST_ID],
    ])('%s, private: goes through, and leaves it there', async (_, from, to, id) => {
      const seriesId = await seedWeekly(HAND, OTHER)

      const { answer, refused } = await heldAndMoved(seriesId, from, to)

      expect(answer).toHaveProperty('data')
      expect(refused).toEqual([])
      expect(await sessionOn(seriesId, to)).toMatchObject({ id, visibility: 'private' })
      expect((await sessionOn(seriesId, HAND)).startAt).toEqual(at(HAND, NEW_HOUR))
    })
  })

  describe.each([REFUSED_ZONE, 'Asia/Calcutta'])('in a series stored in %s', (zone) => {
    async function seedRefusedZone(): Promise<string> {
      const seriesId = await seedWeekly(HAND, OTHER)
      await emptyDay(seriesId, HAND)
      await db.update(eventSeries).set({ timeZone: zone }).where(eq(eventSeries.id, seriesId))
      return seriesId
    }

    it('onto a planned day, at the series’ sharing: goes through', async () => {
      const seriesId = await seedRefusedZone()

      const { answer } = await raced(seriesId, { durationMin: 45 }, () =>
        move(seriesId, [OTHER, HAND]),
      )

      expect(answer).toHaveProperty('data')
      expect(await sharesOn(seriesId, [HAND, OTHER])).toEqual({ [HAND]: ALL, [OTHER]: ALL })
    })

    it('onto a planned day, private: writes nothing', async () => {
      const seriesId = await seedRefusedZone()

      const { answer, left, stored } = await raced(seriesId, { durationMin: 45 }, () =>
        move(seriesId, [OTHER, HAND], { visibility: 'private' }),
      )

      expect(answer).toEqual({ error: SERIES_CHANGED })
      expect(stored).toEqual(left)
    })

    it('onto a day the new rule skips, private: goes through', async () => {
      const seriesId = await seedRefusedZone()

      const { answer } = await raced(seriesId, on(HAND), () =>
        move(seriesId, [OTHER, FAR], { visibility: 'private' }),
      )

      expect(answer).toHaveProperty('data')
    })
  })

  it.each([
    ['at the series’ sharing', {}, {}, ALL],
    ['wider than the series', {}, { visibility: 'public' as const }, ALL],
    [
      'no stricter than the save',
      { visibility: 'private', details: [note('n1', false), note('n2', true)] },
      { visibility: 'busy' as const, details: [note('n1', false), note('n2', true)] },
      'private location description n2',
    ],
    [
      'with only a block of its own unshared',
      {},
      { details: [...FRIENDS.details, note('n9', false)] },
      ALL,
    ],
    [
      'with a list that does not read',
      {},
      { details: ['x', null, 1] as unknown as DetailBlock[] },
      ALL,
    ],
    [
      'with details that are no list',
      {},
      { details: { id: 'n1' } as unknown as DetailBlock[] },
      ALL,
    ],
  ])('onto a planned day, %s: goes through', async (_, fields, values, shown) => {
    const seriesId = await seedWeekly(HAND, OTHER)
    await emptyDay(seriesId, HAND)

    const { answer } = await raced(seriesId, { ...on(HAND), ...fields }, () =>
      move(seriesId, [OTHER, HAND], values),
    )

    expect(answer).toHaveProperty('data')
    expect(await sharesOn(seriesId, [HAND])).toEqual({ [HAND]: shown })
  })

  it('onto a day the new rule skips, private: goes through', async () => {
    const seriesId = await seedWeekly(HAND, OTHER)

    const { answer } = await raced(seriesId, on(HAND), () =>
      move(seriesId, [OTHER, FAR], { visibility: 'private' }),
    )

    expect(answer).toHaveProperty('data')
    expect((await sessionsOf(seriesId)).map(({ startAt }) => dayOf(startAt!))).not.toContain(FAR)
  })

  it('to another hour of its own planned day, private before: goes through and stays so', async () => {
    const seriesId = await seedWeekly(HAND, OTHER)
    await change(seriesId, HAND, { visibility: 'private' })

    const { answer } = await raced(seriesId, on(HAND), () =>
      change(seriesId, HAND, { startAt: at(HAND, NEW_HOUR) }),
    )

    expect(answer).toHaveProperty('data')
    expect((await sessionOn(seriesId, HAND)).visibility).toBe('private')
  })

  it.each([
    // Its list had no `n2`: held to what it showed, the one it is given is unshared.
    ['keep', 'private location description', ALL],
    ['share', 'private location description n2', 'public location description n1 n2'],
  ])('nothing moves: sessions stricter than the series hold up no save (%s)', async (...choice) => {
    const [upcomingSharing, strictOne, beside] = choice
    const seriesId = await seedWeekly(HAND, OTHER)
    const strict = { visibility: 'private' as const, details: [note('n1', false)] }
    // One on a day the save drops, one moved by hand to a day no rule has, one on a kept day
    // whose stored start is finer than a Date.
    await change(seriesId, OTHER, strict)
    await move(seriesId, [OTHER + DAYS_PER_WEEK, FAR + DAYS_PER_WEEK], strict)
    await change(seriesId, HAND, {
      ...strict,
      startAt: sql`${events.startAt} + interval '7 microseconds'`,
    } as never)

    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        ...on(HAND),
        visibility: 'public',
        upcomingSharing,
      }),
    ).toHaveProperty('data')

    expect(await sharesOn(seriesId, [HAND, HAND + DAYS_PER_WEEK])).toEqual({
      [HAND]: strictOne,
      [HAND + DAYS_PER_WEEK]: beside,
    })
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

  it.each(
    LEVELS.flatMap((before) =>
      LEVELS.flatMap((sent) =>
        (['keep', 'share'] as const).map((upcomingSharing) => ({ before, sent, upcomingSharing })),
      ),
    ),
  )(
    'every level against a series going from $before to $sent, as `keepHandCuts` has it ($upcomingSharing)',
    async ({ before, sent, upcomingSharing }) => {
      const days = LEVELS.map((visibility, i) => ({ visibility, day: FIRST_LEVEL_DAY + i }))
      const seriesId = await seedSeries({
        series: { visibility: before },
        byHand: Object.fromEntries(days.map(({ visibility, day }) => [day, { visibility }])),
      })
      const { id: eventId } = await sessionOn(seriesId, EDITED)

      expect(
        await updateSeriesOccurrencesFor(OWNER, {
          eventId,
          fields: { visibility: sent },
          upcomingSharing,
        }),
      ).toHaveProperty('data')

      const rows = await sessionsOf(seriesId)
      for (const { visibility, day } of days) {
        const { visibility: shared } = keepHandCuts(
          { ...FRIENDS, visibility },
          { ...FRIENDS, visibility: before },
          { ...FRIENDS, visibility: sent },
        )
        const held = upcomingSharing === 'keep' && isStricter(visibility, shared)
        const expected = held ? visibility : shared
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
