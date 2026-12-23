import { beforeAll, describe, expect, it, vi } from 'vitest'

// Every way a series' sessions are written, with stricter and with looser
// sharing, against a real Postgres (docs/agents/testing-and-qa.md, "Postgres
// integration tests"). After each one no session shares more than its series,
// and one set more private by hand still is. A new way to write sessions
// belongs in `PATHS`. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { and, eq, gt } from 'drizzle-orm'
import { db } from '@/db'
import { events, eventSeries } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import type { Visibility } from '@/lib/schemas/visibility'
import type { Sharing } from '@/lib/sharing-strictness'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor, updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { generateEvents } from '@/server/generation'
import {
  at,
  dayOf,
  NEW_HOUR,
  NEW_START_MINUTES,
  note,
  OWNER,
  PAST,
  resetOwner,
  seedSeries,
  seriesRow,
  sessionOn,
  sessionsOf,
  shares,
  START_HOUR,
  weekdayOf,
} from './series-sharing-fixture'

const HOUR_MS = 3_600_000
const LEAD_MINUTES = 10
/** All on one weekday, so "Every <Weekday>" reaches each of them. */
const EDITED = 3
const HAND = 10
const OPENED = 17
const FIXED = 24
const CHECKED_IN = 31
/** Set as private as `HAND`, and left in place by a new time. */
const CHECKED_IN_HAND = 38
const LINKED_HAND = 45
/** The last day already generated when the sweep has more to do, and one after it. */
const GENERATED_TO = 46
const NEWLY_GENERATED = 52
/** Fewer than the eight weeks generated ahead, and more than the days before `GENERATED_TO`. */
const MANY_SESSIONS = 50

const LOOSEST_FIRST: readonly Visibility[] = ['public', 'friends', 'busy', 'private']

/** Every part can go either way from here. */
const BEFORE = {
  visibility: 'friends',
  locationVisible: true,
  descriptionVisible: false,
  details: [note('n1', true), note('n2', false)],
} satisfies Sharing

type SharingChange = Omit<Sharing, 'details'> & { readonly details: DetailBlock[] }

const DIRECTIONS: readonly { readonly direction: string; readonly change: SharingChange }[] = [
  {
    direction: 'stricter',
    change: {
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
      details: [note('n1', false), note('n2', false)],
    },
  },
  {
    direction: 'looser',
    change: {
      visibility: 'public',
      locationVisible: true,
      descriptionVisible: true,
      details: [note('n1', true), note('n2', true)],
    },
  },
]

async function saveSeries(seriesId: string, change: Record<string, unknown>): Promise<void> {
  expect(await updateSeriesFor(OWNER, { id: seriesId, ...change })).toHaveProperty('data')
}

/** What is set by hand on `HAND` and the two kept ones: stricter than `BEFORE` in these parts. */
const BY_HAND = {
  visibility: 'private' as const,
  locationVisible: false,
  details: [note('n1', false), note('n2', false)],
}

interface Path {
  readonly path: string
  readonly write: (seriesId: string, change: SharingChange) => Promise<void>
}

const PATHS: readonly Path[] = [
  { path: 'an /events save', write: saveSeries },
  {
    path: 'an /events save that also makes the series fixed',
    write: (seriesId, change) => saveSeries(seriesId, { ...change, fixed: true }),
  },
  {
    path: 'an /events save with a new reminder',
    write: (seriesId, change) =>
      saveSeries(seriesId, { ...change, remindMinutesBefore: LEAD_MINUTES }),
  },
  {
    path: 'an /events save with a new time',
    write: (seriesId, change) =>
      saveSeries(seriesId, { ...change, startMinutes: NEW_START_MINUTES }),
  },
  {
    path: 'an /events save with a new time in another zone',
    write: (seriesId, change) =>
      saveSeries(seriesId, {
        ...change,
        startMinutes: NEW_START_MINUTES,
        // 22:00 in New York is already the next day there.
        timeZone: 'Europe/Berlin',
      }),
  },
  {
    path: 'an /events save with a new time and a weekday with its own blocks',
    write: (seriesId, change) =>
      saveSeries(seriesId, {
        ...change,
        startMinutes: NEW_START_MINUTES,
        // The other way round from the series' own.
        dayVariants: [
          {
            weekday: weekdayOf(HAND),
            details: change.details.map((block) => ({ ...block, shared: !block.shared })),
          },
        ],
      }),
  },
  {
    // It sends no sharing of its own: it follows a save that did.
    path: '"Every <Weekday>" after an /events save',
    write: async (seriesId, change) => {
      await saveSeries(seriesId, { ...change })
      expect(
        await updateSeriesDayFor(OWNER, {
          eventId: (await sessionOn(seriesId, EDITED)).id,
          startAt: at(EDITED, NEW_HOUR).toISOString(),
          endAt: new Date(at(EDITED, NEW_HOUR).getTime() + HOUR_MS).toISOString(),
        }),
      ).toHaveProperty('data')
    },
  },
  {
    path: '"All in series"',
    write: async (seriesId, change) => {
      expect(
        await updateSeriesOccurrencesFor(OWNER, {
          eventId: (await sessionOn(seriesId, EDITED)).id,
          fields: change,
        }),
      ).toHaveProperty('data')
    },
  },
  {
    path: 'generation after an /events save',
    write: async (seriesId, change) => {
      const last = at(GENERATED_TO, START_HOUR)
      await db.delete(events).where(and(eq(events.seriesId, seriesId), gt(events.startAt, last)))
      await db
        .update(eventSeries)
        .set({ generatedThrough: last })
        .where(eq(eventSeries.id, seriesId))
      await saveSeries(seriesId, { ...change })
      await generateEvents(OWNER)
    },
  },
]

const CELLS = PATHS.flatMap((path) => DIRECTIONS.map((direction) => ({ ...path, ...direction })))

function sharesMore(row: Sharing, series: Sharing): boolean {
  const unshared = new Set(series.details.filter((block) => !block.shared).map(({ id }) => id))
  return (
    LOOSEST_FIRST.indexOf(row.visibility) < LOOSEST_FIRST.indexOf(series.visibility) ||
    (row.locationVisible && !series.locationVisible) ||
    (row.descriptionVisible && !series.descriptionVisible) ||
    row.details.some((block) => block.shared && unshared.has(block.id))
  )
}

/** The sessions sharing more than their series does on their weekday, by day. */
async function looserThanSeries(seriesId: string): Promise<string[]> {
  const series = await seriesRow(seriesId)
  return (await sessionsOf(seriesId))
    .filter((row) => {
      const weekday = weekdayOf(dayOf(row.startAt!))
      const own = series.dayVariants.find((variant) => variant.weekday === weekday)?.details
      return sharesMore(row, { ...series, details: own ?? series.details })
    })
    .map((row) => `day ${dayOf(row.startAt!)}: ${shares(row)}`)
}

/**
 * The sessions sharing more than one a person made more private on the same
 * day in New York or, for the two every save keeps, in the zone the series is
 * in now.
 */
async function looserThanByHand(seriesId: string): Promise<string[]> {
  // The parts `BEFORE` did not share were not made stricter by hand.
  const byHand = { ...BY_HAND, descriptionVisible: true, details: [note('n1', false)] }
  const kept = [CHECKED_IN_HAND, LINKED_HAND]
  const { timeZone } = await seriesRow(seriesId)
  const now = new Intl.DateTimeFormat('en-CA', { timeZone: timeZone!, dateStyle: 'short' })
  const isByHand = (start: Date): boolean =>
    [HAND, ...kept].includes(dayOf(start)) ||
    kept.some((day) => now.format(at(day, START_HOUR)) === now.format(start))
  return (await sessionsOf(seriesId))
    .filter((row) => isByHand(row.startAt!) && sharesMore(row, byHand))
    .map((row) => `day ${dayOf(row.startAt!)}: ${shares(row)}`)
}

/** Past, completed, fixed, checked-in and hand-changed sessions among the plain ones. */
async function seedMixed(): Promise<string> {
  return seedSeries({
    series: BEFORE,
    byHand: {
      [PAST]: { visibility: 'public' },
      [HAND]: BY_HAND,
      [CHECKED_IN_HAND]: BY_HAND,
      [LINKED_HAND]: BY_HAND,
      // Only the level: a save leaves a part it does not make stricter as the person set it.
      [OPENED]: { visibility: 'public' },
      [FIXED]: { fixed: true },
    },
    checkedIn: [CHECKED_IN, CHECKED_IN_HAND],
    linked: [LINKED_HAND],
  })
}

beforeAll(resetOwner)

describe('sessions share no more than their series', () => {
  it.each(CELLS)('$path, $direction', async ({ write, change }) => {
    const seriesId = await seedMixed()

    await write(seriesId, change)

    // The save landed, and the sessions are there to look at.
    expect(shares(await seriesRow(seriesId))).toBe(shares(change))
    expect((await sessionsOf(seriesId)).length).toBeGreaterThan(MANY_SESSIONS)
    await sessionOn(seriesId, NEWLY_GENERATED)
    expect(await looserThanSeries(seriesId)).toEqual([])
    expect(await looserThanByHand(seriesId)).toEqual([])

    const hand = await sessionOn(seriesId, HAND)
    expect({
      visibility: hand.visibility,
      locationVisible: hand.locationVisible,
      n1: hand.details.find((block) => block.id === 'n1')?.shared,
    }).toEqual({ visibility: 'private', locationVisible: false, n1: false })
  })

  it('but for one a person opens up afterwards, which later saves and sweeps leave', async () => {
    const seriesId = await seedMixed()
    await saveSeries(seriesId, { ...DIRECTIONS[0]!.change })
    await db
      .update(events)
      .set({ visibility: 'friends' })
      .where(eq(events.id, (await sessionOn(seriesId, OPENED)).id))

    await saveSeries(seriesId, { title: 'Night walk' })
    await generateEvents(OWNER)

    expect(await looserThanSeries(seriesId)).toEqual([`day ${OPENED}: friends`])
  })
})
