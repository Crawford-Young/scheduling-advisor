import { and, eq, gte } from 'drizzle-orm'
import { beforeAll, describe, expect, it, vi } from 'vitest'

// "All in series" and what each session shares, against a real Postgres
// (docs/agents/testing-and-qa.md, "Postgres integration tests"). Looser
// sharing leaves the sessions set more private by hand; stricter sharing
// reaches every session of the series. Only `next/cache` and `server-only`
// are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { SERIES_FIXED_ERROR, type SeriesOccurrenceFields } from '@/lib/schemas/event-bulk'
import { FIXED_EVENT_ERROR, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { generateEvents } from '@/server/generation'
import {
  at,
  dayOf,
  NEW_HOUR,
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

const HOUR_MS = 3_600_000
const EDITED = 3
const HAND = 10
const OPENED = 17
const PLAIN = 24

const ALL = 'friends location description n1 n2'

beforeAll(resetOwner)

function blocks(n1: boolean, n2: boolean): DetailBlock[] {
  return [note('n1', n1), note('n2', n2)]
}

/** Saves `fields` from the edited session's dialog as "All in series", the upcoming sessions shared too. */
async function saveAll(
  seriesId: string,
  fields: SeriesOccurrenceFields,
  options?: { readonly unlessFixed: boolean },
): Promise<void> {
  const edited = await sessionOn(seriesId, EDITED)
  expect(
    await updateSeriesOccurrencesFor(
      OWNER,
      { eventId: edited.id, fields, upcomingSharing: 'share' },
      options,
    ),
  ).toHaveProperty('data')
}

describe('"All in series" with looser sharing', () => {
  it('the level: sessions at the old one or looser move, stricter ones stay', async () => {
    const seriesId = await seedSeries({
      series: { visibility: 'busy' },
      byHand: { [HAND]: { visibility: 'private' }, [OPENED]: { visibility: 'friends' } },
    })

    await saveAll(seriesId, { visibility: 'public' })

    expect(await sharesOn(seriesId, [EDITED, HAND, OPENED, PLAIN])).toEqual({
      [EDITED]: 'public location description n1 n2',
      [HAND]: 'private location description n1 n2',
      [OPENED]: 'public location description n1 n2',
      [PLAIN]: 'public location description n1 n2',
    })
    expect(shares(await seriesRow(seriesId))).toBe('public location description n1 n2')
  })

  it('an opened-up session takes the new level even when that is stricter than its own', async () => {
    const seriesId = await seedSeries({
      series: { visibility: 'private' },
      byHand: { [OPENED]: { visibility: 'public' } },
    })

    await saveAll(seriesId, { visibility: 'busy' })

    expect(await sharesOn(seriesId, [EDITED, OPENED, PLAIN])).toEqual({
      [EDITED]: 'busy location description n1 n2',
      [OPENED]: 'busy location description n1 n2',
      [PLAIN]: 'busy location description n1 n2',
    })
  })

  it('the edited session takes exactly what was sent, stricter by hand or not', async () => {
    const byHand = {
      visibility: 'private' as const,
      locationVisible: false,
      descriptionVisible: false,
      details: blocks(false, false),
    }
    const seriesId = await seedSeries({ byHand: { [EDITED]: byHand, [HAND]: byHand } })

    await saveAll(seriesId, {
      visibility: 'public',
      locationVisible: true,
      descriptionVisible: true,
      details: blocks(true, true),
    })

    expect(await sharesOn(seriesId, [EDITED, HAND, PLAIN])).toEqual({
      [EDITED]: 'public location description n1 n2',
      [HAND]: 'private',
      [PLAIN]: 'public location description n1 n2',
    })
    expect(shares(await seriesRow(seriesId))).toBe('public location description n1 n2')
  })

  it('a share switched on: off by hand only where the series had it on', async () => {
    const seriesId = await seedSeries({
      // The location was on for the series, the description off for every session.
      series: { descriptionVisible: false },
      byHand: {
        [EDITED]: { locationVisible: false },
        [HAND]: { locationVisible: false },
      },
    })

    await saveAll(seriesId, { locationVisible: true, descriptionVisible: true })

    expect(await sharesOn(seriesId, [EDITED, HAND, PLAIN])).toEqual({
      [EDITED]: ALL,
      [HAND]: 'friends description n1 n2',
      [PLAIN]: ALL,
    })
  })

  it('blocks replaced: new text everywhere, unshared by hand stays unshared', async () => {
    const seriesId = await seedSeries({
      // n2 was unshared for every session, so no session has it off by hand.
      series: { details: blocks(true, false) },
      byHand: { [HAND]: { details: [note('n2', false), note('n1', false)] } },
    })
    const sent = [{ ...note('n1', true), text: 'Two laps' }, note('n2', true), note('n3', true)]

    await saveAll(seriesId, { details: sent })

    for (const day of [EDITED, PLAIN]) {
      expect((await sessionOn(seriesId, day)).details).toEqual(sent)
    }
    expect((await sessionOn(seriesId, HAND)).details).toEqual([
      { ...sent[0], shared: false },
      sent[1],
      sent[2],
    ])
    expect((await seriesRow(seriesId)).details).toEqual(sent)
  })

  it('a weekday with its own blocks keeps them, and a private session of it linked to Google its level', async () => {
    const LINKED = HAND + 1
    const SAME_WEEKDAY = OPENED + 1
    const own = [note('w1', true), note('n1', false)]
    const seriesId = await seedSeries({
      series: { visibility: 'private', details: blocks(false, true) },
      byHand: { [LINKED]: { details: own }, [SAME_WEEKDAY]: { details: own } },
      linked: [LINKED, HAND],
    })
    await db
      .update(eventSeries)
      .set({ dayVariants: [{ weekday: weekdayOf(LINKED), details: own }] })
      .where(eq(eventSeries.id, seriesId))

    await saveAll(seriesId, { visibility: 'friends', details: blocks(true, true) })

    expect(await sharesOn(seriesId, [LINKED, SAME_WEEKDAY, HAND, PLAIN])).toEqual({
      [LINKED]: 'private location description w1',
      [SAME_WEEKDAY]: 'friends location description w1',
      [HAND]: 'private location description n1 n2',
      [PLAIN]: ALL,
    })
  })

  it('leaves past and completed sessions as they were', async () => {
    const seriesId = await seedSeries()
    const before = [await sessionOn(seriesId, PAST), await sessionOn(seriesId, PAST_DONE)]

    await saveAll(seriesId, { visibility: 'public' })

    expect([await sessionOn(seriesId, PAST), await sessionOn(seriesId, PAST_DONE)]).toEqual(before)
  })
})

describe('"All in series" with stricter sharing', () => {
  it.each([
    { name: 'a save anyone makes', options: undefined },
    { name: 'a save that is refused on a fixed event', options: { unlessFixed: true } },
  ])(
    '$name reaches every upcoming session, and the past and completed ones',
    async ({ options }) => {
      const seriesId = await seedSeries({
        byHand: {
          [HAND]: { visibility: 'private', details: blocks(true, false) },
          [OPENED]: { visibility: 'public' },
          [PAST]: { visibility: 'public', details: [note('n2', true), note('n1', true)] },
          [PAST_DONE]: { visibility: 'private' },
        },
      })

      await saveAll(
        seriesId,
        {
          visibility: 'busy',
          locationVisible: false,
          descriptionVisible: false,
          details: blocks(false, true),
        },
        options,
      )

      expect(await sharesOn(seriesId, [PAST, PAST_DONE, EDITED, HAND, OPENED, PLAIN])).toEqual({
        [PAST]: 'busy n2',
        [PAST_DONE]: 'private n2',
        [EDITED]: 'busy n2',
        [HAND]: 'private',
        [OPENED]: 'busy n2',
        [PLAIN]: 'busy n2',
      })
      expect(shares(await seriesRow(seriesId))).toBe('busy n2')
    },
  )

  it.each([
    { name: 'a save anyone makes', options: undefined },
    { name: 'a save that is refused on a fixed event', options: { unlessFixed: true } },
  ])(
    '$name: private with the location off is what every row then is, past and completed ones included',
    async ({ options }) => {
      const seriesId = await seedSeries({
        byHand: {
          [PAST]: { visibility: 'public' },
          [HAND]: { visibility: 'private' },
          [OPENED]: { visibility: 'public' },
          [PLAIN]: { locationVisible: false },
        },
      })

      await saveAll(seriesId, { visibility: 'private', locationVisible: false }, options)

      const rows = await sessionsOf(seriesId)
      expect(rows.map((row) => dayOf(row.startAt!))).toEqual(
        expect.arrayContaining([PAST, PAST_DONE, EDITED, HAND, OPENED, PLAIN]),
      )
      expect(new Set(rows.map(shares))).toEqual(new Set(['private description n1 n2']))
      expect(shares(await seriesRow(seriesId))).toBe('private description n1 n2')
    },
  )

  it('changes only the sharing of a past or completed session', async () => {
    const seriesId = await seedSeries()
    const before = [await sessionOn(seriesId, PAST), await sessionOn(seriesId, PAST_DONE)]

    await saveAll(seriesId, {
      title: 'Night walk',
      description: 'Along the river',
      location: 'Bridge',
      remindMinutesBefore: 10,
      visibility: 'private',
      details: [{ ...note('n1', false), text: 'Two laps' }, note('n2', true)],
    })

    const after = [await sessionOn(seriesId, PAST), await sessionOn(seriesId, PAST_DONE)]
    expect(after).toEqual(
      before.map((row) => ({
        ...row,
        visibility: 'private',
        // The block is unshared where it stands: its text is that day's own.
        details: blocks(false, true),
        updatedAt: expect.any(Date),
      })),
    )
    expect((await sessionOn(seriesId, PLAIN)).title).toBe('Night walk')
  })

  it('stricter than the edited session alone: past sessions looser than that follow too', async () => {
    const opened = { visibility: 'public' as const }
    const seriesId = await seedSeries({
      series: { visibility: 'private' },
      byHand: { [EDITED]: opened, [OPENED]: opened, [PAST]: opened },
    })

    await saveAll(seriesId, { visibility: 'busy' })

    expect(await sharesOn(seriesId, [PAST, PAST_DONE, EDITED, OPENED, PLAIN])).toEqual({
      [PAST]: 'busy location description n1 n2',
      // Stricter than the new level already.
      [PAST_DONE]: 'private location description n1 n2',
      [EDITED]: 'busy location description n1 n2',
      [OPENED]: 'busy location description n1 n2',
      [PLAIN]: 'busy location description n1 n2',
    })
  })

  it('a share switched off beside a looser level: past sessions take the first alone', async () => {
    const seriesId = await seedSeries()

    await saveAll(seriesId, { visibility: 'public', locationVisible: false })

    expect(await sharesOn(seriesId, [PAST, PAST_DONE, EDITED, PLAIN])).toEqual({
      [PAST]: 'friends description n1 n2',
      [PAST_DONE]: 'friends description n1 n2',
      [EDITED]: 'public description n1 n2',
      [PLAIN]: 'public description n1 n2',
    })
  })
})

describe('"All in series" that switches a block off, and a weekday with its own copy of it', () => {
  // Two sessions on the weekday of the past one, which is not the edited one's.
  const STANDING = 9
  const LATER = 23
  const OWN_LENGTH = 30
  const EDITED_LENGTH = 90
  const own = (n1: boolean) => [
    { ...note('n3', true), text: 'Own first' },
    { ...note('n1', n1), text: 'Own words' },
  ]

  /** Removes the sessions from `day` on and has the sweep generate them again. */
  async function generateAgainFrom(seriesId: string, day: number): Promise<void> {
    await db
      .delete(events)
      .where(and(eq(events.seriesId, seriesId), gte(events.startAt, at(day, 0))))
    await db
      .update(eventSeries)
      .set({ generatedThrough: at(day, 0) })
      .where(eq(eventSeries.id, seriesId))
    await generateEvents(OWNER)
  }

  async function seedOwnCopy(): Promise<string> {
    const seriesId = await seedSeries({ byHand: { [PAST]: { details: own(true) } } })
    await db
      .update(eventSeries)
      .set({
        dayVariants: [
          { weekday: weekdayOf(PAST), durationMin: OWN_LENGTH, title: 'Hills', details: own(true) },
        ],
      })
      .where(eq(eventSeries.id, seriesId))
    await generateAgainFrom(seriesId, 1)
    expect((await sessionOn(seriesId, STANDING)).details).toEqual(own(true))
    return seriesId
  }

  it.each([
    { name: 'on its own', time: {}, kept: { durationMin: OWN_LENGTH } },
    {
      name: 'with a new length, which every weekday takes',
      time: {
        startAt: at(EDITED, START_HOUR).toISOString(),
        endAt: new Date(at(EDITED, START_HOUR).getTime() + 1.5 * HOUR_MS).toISOString(),
      },
      kept: {},
    },
  ])(
    '$name: the copy, its sessions and the ones generated later have it off',
    async ({ time, kept }) => {
      const seriesId = await seedOwnCopy()
      const edited = await sessionOn(seriesId, EDITED)

      expect(
        await updateSeriesOccurrencesFor(OWNER, {
          eventId: edited.id,
          ...time,
          fields: { details: blocks(false, true) },
        }),
      ).toHaveProperty('data')
      await generateAgainFrom(seriesId, LATER)

      const series = await seriesRow(seriesId)
      expect(series.durationMin).toBe('durationMin' in kept ? 60 : EDITED_LENGTH)
      expect(series.dayVariants).toEqual([
        { weekday: weekdayOf(PAST), title: 'Hills', details: own(false), ...kept },
      ])
      for (const day of [PAST, STANDING, LATER]) {
        expect((await sessionOn(seriesId, day)).details, `day ${day}`).toEqual(own(false))
      }
    },
  )
})

describe('"All in series" that changes no sharing', () => {
  it('a new title leaves what every session shares', async () => {
    const days = [PAST, PAST_DONE, EDITED, HAND, OPENED, PLAIN]
    const seriesId = await seedSeries({
      byHand: {
        [HAND]: { visibility: 'private', locationVisible: false, details: blocks(false, true) },
        [OPENED]: { visibility: 'public' },
      },
    })
    const before = await sharesOn(seriesId, days)

    await saveAll(seriesId, { title: 'Night walk' })

    expect(await sharesOn(seriesId, days)).toEqual(before)
    expect(shares(await seriesRow(seriesId))).toBe(ALL)
    expect((await sessionOn(seriesId, HAND)).title).toBe('Night walk')
  })

  it.each([
    {
      name: 'a save refused on a fixed event',
      time: {},
      options: { unlessFixed: true },
      error: FIXED_EVENT_ERROR,
    },
    {
      name: 'a move held by a fixed event',
      time: {
        startAt: at(EDITED, NEW_HOUR).toISOString(),
        endAt: new Date(at(EDITED, NEW_HOUR).getTime() + HOUR_MS).toISOString(),
      },
      options: {},
      error: SERIES_FIXED_ERROR,
    },
  ])(
    '$name writes nothing, past sessions and series included',
    async ({ time, options, error }) => {
      const seriesId = await seedSeries({ byHand: { [PLAIN]: { fixed: true } } })
      const before = { series: await seriesRow(seriesId), sessions: await sessionsOf(seriesId) }
      const edited = await sessionOn(seriesId, EDITED)

      const result = await updateSeriesOccurrencesFor(
        OWNER,
        {
          eventId: edited.id,
          ...time,
          fields: { visibility: 'private', locationVisible: false, details: blocks(false, false) },
        },
        options,
      )

      expect(result).toEqual({ error })
      expect({ series: await seriesRow(seriesId), sessions: await sessionsOf(seriesId) }).toEqual(
        before,
      )
    },
  )
})
