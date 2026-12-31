import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

// What a session set more private by hand keeps when a rule change replaces it,
// against a real Postgres (docs/agents/testing-and-qa.md, "Postgres integration
// tests"). Every edit here moves the session from 22:00 to 18:00 in New York:
// the same day there, two days in UTC, so sessions match only on the series'
// own calendar. Only `next/cache` and `server-only` are mocked.

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))

import { eq } from 'drizzle-orm'
import { db } from '@/db'
import { checkIns, events, eventSeries } from '@/db/schema'
import { SERIES_CHANGED } from '@/lib/refusals'
import type { Sharing } from '@/lib/sharing-strictness'
import { updateSeriesFor } from '@/server/core/series'
import { updateSeriesDayFor } from '@/server/core/series-edit'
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
  sessionOn,
  sessionsOf,
  shares,
  sharesOn,
  START_HOUR,
  weekdayOf,
} from './series-sharing-fixture'
import { justBefore, restoreFetch } from './support/race'

const HOUR_MS = 3_600_000
/** The session an "Every <Weekday>" edit is made on; every other day named here is its weekday too. */
const EDITED = 3
const HAND = 10
const PLAIN = 17
const HAND_TOO = 24
/** Next to `HAND`, on another weekday: a day read in UTC would hand it `HAND`'s sharing. */
const DAY_AFTER = 11

const HOUR = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  hourCycle: 'h23',
})

const ALL = 'friends location description n1 n2'

beforeAll(resetOwner)
afterEach(restoreFetch)

async function changeRule(seriesId: string, change: Record<string, unknown> = {}): Promise<void> {
  expect(
    await updateSeriesFor(OWNER, {
      id: seriesId,
      startMinutes: NEW_START_MINUTES,
      ...SHARE_TOO,
      ...change,
    }),
  ).toHaveProperty('data')
}

/** Sharing the upcoming sessions too, where the change shares more. */
const SHARE_TOO = { upcomingSharing: 'share' }

/** The two edits that remove sessions and plan new ones in their place. */
const REBUILDS = [
  { name: 'a rule change', rebuild: (seriesId: string) => changeRule(seriesId) },
  {
    name: 'an "Every <Weekday>" time change',
    rebuild: async (seriesId: string) => {
      const edited = await sessionOn(seriesId, EDITED)
      expect(
        await updateSeriesDayFor(OWNER, {
          eventId: edited.id,
          startAt: at(EDITED, NEW_HOUR).toISOString(),
          endAt: new Date(at(EDITED, NEW_HOUR).getTime() + HOUR_MS).toISOString(),
        }),
      ).toHaveProperty('data')
    },
  },
] as const

interface HandCase {
  readonly name: string
  readonly series?: Partial<Sharing>
  readonly byHand: Partial<Sharing>
  readonly kept: string
}

/** What a person set on one session, and what the session planned in its place shares. */
const HAND_CASES: readonly HandCase[] = [
  {
    name: 'a stricter level',
    byHand: { visibility: 'private' },
    kept: 'private location description n1 n2',
  },
  {
    name: 'the location off',
    byHand: { locationVisible: false },
    kept: 'friends description n1 n2',
  },
  {
    name: 'the description off',
    byHand: { descriptionVisible: false },
    kept: 'friends location n1 n2',
  },
  {
    name: 'one block unshared, the blocks in another order',
    byHand: { details: [note('n2', false), note('n1', true)] },
    kept: 'friends location description n1',
  },
  {
    name: 'every part at once',
    byHand: {
      visibility: 'busy',
      locationVisible: false,
      descriptionVisible: false,
      details: [note('n1', false), note('n2', false)],
    },
    kept: 'busy',
  },
  {
    name: 'a stricter level and a looser share: only the stricter part is kept',
    series: { locationVisible: false },
    byHand: { visibility: 'private', locationVisible: true },
    kept: 'private description n1 n2',
  },
]

describe.each(REBUILDS)('$name', ({ rebuild }) => {
  it.each(HAND_CASES)(
    'keeps what a session has more private by hand: $name',
    async ({ series, byHand, kept }) => {
      const seriesId = await seedSeries({
        series,
        byHand: { [HAND]: { ...byHand, details: [...(byHand.details ?? FRIENDS.details)] } },
      })
      const before = await sessionOn(seriesId, HAND)

      await rebuild(seriesId)

      const after = await sessionOn(seriesId, HAND)
      // A new row at the new time, not the old one left in place.
      expect(after.id).not.toBe(before.id)
      expect(after.startAt).toEqual(at(HAND, NEW_HOUR))
      const rest = series?.locationVisible === false ? 'friends description n1 n2' : ALL
      expect(await sharesOn(seriesId, [HAND, DAY_AFTER, PLAIN, HAND_TOO])).toEqual({
        [HAND]: kept,
        [DAY_AFTER]: rest,
        [PLAIN]: rest,
        [HAND_TOO]: rest,
      })
    },
  )

  it('gives a session opened up by hand the series’ sharing', async () => {
    const seriesId = await seedSeries({
      series: { locationVisible: false, details: [note('n1', false), note('n2', true)] },
      byHand: { [HAND]: { ...FRIENDS, visibility: 'public', details: [...FRIENDS.details] } },
    })

    await rebuild(seriesId)

    expect(await sharesOn(seriesId, [HAND, PLAIN])).toEqual({
      [HAND]: 'friends description n2',
      [PLAIN]: 'friends description n2',
    })
  })

  it('two sessions on one day: the new one takes the stricter of both, part by part', async () => {
    const seriesId = await seedSeries({
      byHand: { [HAND]: { visibility: 'private', details: [note('n1', false), note('n2', true)] } },
    })
    const first = await sessionOn(seriesId, HAND)
    await db.insert(events).values({
      ...first,
      id: undefined,
      // Generated at the series' own time as well: an earlier edit can leave such a pair.
      visibility: 'busy',
      locationVisible: false,
      details: [note('n1', true), note('n2', false)],
    })

    await rebuild(seriesId)

    expect(await sharesOn(seriesId, [HAND, PLAIN])).toEqual({
      [HAND]: 'private description',
      [PLAIN]: ALL,
    })
  })
})

describe('a rule change that also changes what the series shares', () => {
  it('looser: sessions at the old level or looser follow, the ones set stricter stay', async () => {
    const seriesId = await seedSeries({
      series: { visibility: 'busy', locationVisible: false, details: [note('n1', true)] },
      byHand: {
        [EDITED]: { visibility: 'friends' },
        [HAND]: { visibility: 'private', descriptionVisible: false },
        [HAND_TOO]: { details: [note('n1', false)] },
      },
    })

    await changeRule(seriesId, { visibility: 'public', locationVisible: true })

    expect(await sharesOn(seriesId, [EDITED, HAND, PLAIN, HAND_TOO])).toEqual({
      [EDITED]: 'public location description n1',
      [HAND]: 'private location n1',
      [PLAIN]: 'public location description n1',
      [HAND_TOO]: 'public location description',
    })
  })

  it('looser, the upcoming sessions kept: each shares what the one before it did', async () => {
    const seriesId = await seedSeries({
      series: { visibility: 'busy', locationVisible: false, details: [note('n1', true)] },
      byHand: {
        [EDITED]: { visibility: 'friends' },
        [HAND]: { visibility: 'private', descriptionVisible: false },
        [HAND_TOO]: { details: [note('n1', false)] },
      },
    })
    const change = { visibility: 'public', locationVisible: true, upcomingSharing: 'keep' }

    await changeRule(seriesId, change)

    expect(await sharesOn(seriesId, [EDITED, HAND, PLAIN, HAND_TOO])).toEqual({
      [EDITED]: 'friends description n1',
      [HAND]: 'private n1',
      [PLAIN]: 'busy description n1',
      [HAND_TOO]: 'busy description',
    })
  })

  it('stricter: every session is at least as strict, and one stricter still stays', async () => {
    const seriesId = await seedSeries({
      byHand: {
        [EDITED]: { visibility: 'public' },
        [HAND]: { visibility: 'private', locationVisible: false },
      },
    })

    await changeRule(seriesId, {
      visibility: 'busy',
      details: [note('n1', false), note('n2', true)],
    })

    expect(await sharesOn(seriesId, [EDITED, HAND, PLAIN])).toEqual({
      [EDITED]: 'busy location description n2',
      [HAND]: 'private description n2',
      [PLAIN]: 'busy location description n2',
    })
  })

  it('blocks replaced: one unshared by hand takes the new text and stays unshared', async () => {
    const seriesId = await seedSeries({
      byHand: { [HAND]: { details: [note('n1', false), note('n2', true)] } },
    })
    const rewritten = { ...note('n1', true), text: 'Two laps' }

    await changeRule(seriesId, { details: [note('n3', true), rewritten] })

    expect((await sessionOn(seriesId, HAND)).details).toEqual([
      note('n3', true),
      { ...rewritten, shared: false },
    ])
    expect((await sessionOn(seriesId, PLAIN)).details).toEqual([note('n3', true), rewritten])
  })

  describe('a block a session has unshared by hand', () => {
    const OWN_BLOCK = 'n9'
    const own = (shared: boolean) => note(OWN_BLOCK, shared)
    const WITHOUT = 'friends location description'
    const WITH = `${WITHOUT} ${OWN_BLOCK}`

    it.each([
      ['has no such block', FRIENDS.details],
      ['has a list that cannot be read', [{ id: OWN_BLOCK, kind: 'unknown' }] as never],
    ])('stays off where the series %s', async (_, details) => {
      const seriesId = await seedSeries({
        byHand: { [HAND]: { details: [own(false)] }, [HAND_TOO]: { details: [own(true)] } },
      })
      await db
        .update(eventSeries)
        .set({ details: [...details] })
        .where(eq(eventSeries.id, seriesId))

      await changeRule(seriesId, { details: [own(true)] })

      expect(await sharesOn(seriesId, [HAND, PLAIN, HAND_TOO])).toEqual({
        [HAND]: WITHOUT,
        [PLAIN]: WITH,
        [HAND_TOO]: WITH,
      })
      // The one that stays off is there with it, unshared.
      expect((await sessionOn(seriesId, HAND)).details).toEqual([own(false)])
    })

    it('follows the series where that had it unshared too', async () => {
      const seriesId = await seedSeries({ series: { details: [own(false)] } })

      await changeRule(seriesId, { details: [own(true)] })

      expect(await sharesOn(seriesId, [HAND, PLAIN])).toEqual({ [HAND]: WITH, [PLAIN]: WITH })
    })

    it('stays off when the list of the session cannot be read', async () => {
      const seriesId = await seedSeries({
        series: { details: [own(true)] },
        byHand: {
          [HAND]: { details: [{ id: OWN_BLOCK, kind: 'unknown', shared: false }] as never },
          [HAND_TOO]: { details: [{ id: OWN_BLOCK, kind: 'unknown', shared: true }] as never },
        },
      })

      await changeRule(seriesId)

      expect(await sharesOn(seriesId, [HAND, PLAIN, HAND_TOO])).toEqual({
        [HAND]: WITHOUT,
        [PLAIN]: WITH,
        [HAND_TOO]: WITH,
      })
    })
  })

  // Google's own private flag is stored as that level alone.
  it.each(['busy', 'friends', 'public'] as const)(
    'a private series set to %s: the new session beside a private one linked to Google is private',
    async (visibility) => {
      const seriesId = await seedSeries({
        series: { visibility: 'private' },
        byHand: { [HAND_TOO]: { visibility: 'busy' } },
        linked: [HAND, HAND_TOO],
        checkedIn: [PLAIN],
      })

      await changeRule(seriesId, { visibility })

      const parts = 'location description n1 n2'
      expect(await rowsOn(seriesId, HAND)).toEqual([`18: private ${parts}`, `22: private ${parts}`])
      // No link holds this one, and no private flag the next.
      expect(await rowsOn(seriesId, PLAIN)).toEqual([
        `18: ${visibility} ${parts}`,
        `22: ${visibility} ${parts}`,
      ])
      expect(await rowsOn(seriesId, HAND_TOO)).toEqual([
        `18: ${visibility} ${parts}`,
        `22: busy ${parts}`,
      ])
      expect(await rowsOn(seriesId, DAY_AFTER)).toEqual([`18: ${visibility} ${parts}`])
    },
  )

  it('a weekday with its own blocks is compared with those', async () => {
    const own = [note('w1', true), note('w2', false)]
    const seriesId = await seedSeries()
    expect(
      await updateSeriesFor(OWNER, {
        id: seriesId,
        dayVariants: [{ weekday: weekdayOf(HAND), details: own }],
        startMinutes: NEW_START_MINUTES - 1,
      }),
    ).toHaveProperty('data')
    await db
      .update(events)
      .set({ details: [note('w1', false), note('w2', false)] })
      .where(eq(events.id, (await sessionOn(seriesId, HAND)).id))

    await changeRule(seriesId)

    expect(await sharesOn(seriesId, [HAND, PLAIN, DAY_AFTER])).toEqual({
      [HAND]: 'friends location description',
      [PLAIN]: 'friends location description w1',
      [DAY_AFTER]: ALL,
    })
  })
})

/** Why a rule change leaves a session where it is, though it takes no day from the new rule. */
const KEPT = [
  // `opened`: what the kept row, a private one, shares once the save opens n1 on its
  // weekday. One linked to Google is left whole.
  { name: 'one with a check-in', seeded: { checkedIn: [HAND] }, row: {}, opened: ' n1' },
  { name: 'one linked to Google', seeded: { linked: [HAND] }, row: {}, opened: '' },
  { name: 'one already completed', seeded: {}, row: { status: 'completed' as const }, opened: '' },
] as const

/** Every session on `day`, first to last: its hour in New York and what it shares. */
async function rowsOn(seriesId: string, day: number): Promise<string[]> {
  return (await sessionsOf(seriesId))
    .filter((row) => dayOf(row.startAt!) === day)
    .map((row) => `${HOUR.format(row.startAt!)}: ${shares(row)}`)
}

describe.each(KEPT)('a session that stays in place: $name', ({ seeded, row, opened }) => {
  const strict = { visibility: 'private' as const, details: [note('n1', false), note('n2', true)] }
  const STRICT = 'private location description n2'

  it.each(REBUILDS)('$name: the new one beside it is as private', async ({ rebuild }) => {
    const seriesId = await seedSeries({ ...seeded, byHand: { [HAND]: { ...strict, ...row } } })

    await rebuild(seriesId)

    expect(await rowsOn(seriesId, HAND)).toEqual([`18: ${STRICT}`, `22: ${STRICT}`])
    expect(await rowsOn(seriesId, PLAIN)).toEqual([`18: ${ALL}`])
  })

  it('a new time and a looser level in one save: the new one beside it is as private', async () => {
    const seriesId = await seedSeries({ ...seeded, byHand: { [HAND]: { ...strict, ...row } } })

    await changeRule(seriesId, { visibility: 'public' })

    expect(await rowsOn(seriesId, HAND)).toEqual([`18: ${STRICT}`, `22: ${STRICT}`])
    expect(await rowsOn(seriesId, PLAIN)).toEqual(['18: public location description n1 n2'])
  })

  it.each([
    ['as the series has it', { visibility: 'friends' as const }, ALL],
    ['opened up by hand', { visibility: 'public' as const }, 'public location description n1 n2'],
  ])('%s: the new one beside it takes the series’ sharing', async (_, byHand, own) => {
    const seriesId = await seedSeries({ ...seeded, byHand: { [HAND]: { ...byHand, ...row } } })

    await changeRule(seriesId)

    expect(await rowsOn(seriesId, HAND)).toEqual([`18: ${ALL}`, `22: ${own}`])
  })

  it('a block of its own, unshared: the new one beside it has it unshared', async () => {
    const own = (shared: boolean) => [...FRIENDS.details, note('n9', shared)]
    const seriesId = await seedSeries({
      ...seeded,
      byHand: { [HAND]: { details: own(false), ...row } },
    })

    await changeRule(seriesId, { details: own(true) })

    expect(await rowsOn(seriesId, HAND)).toEqual([`18: ${ALL}`, `22: ${ALL}`])
    expect(await rowsOn(seriesId, PLAIN)).toEqual([`18: ${ALL} n9`])
  })

  it('its weekday with its own blocks: compared with those, not the series’', async () => {
    const seriesId = await seedSeries({
      ...seeded,
      series: { details: [note('n1', true), note('n2', false)] },
      // n1 is off as its weekday has it; n2 is on there, and off by hand.
      byHand: {
        [HAND]: {
          visibility: 'private',
          details: [note('n1', false), note('n2', false)],
          ...row,
        },
      },
    })
    const own = [note('n1', false), note('n2', true)]
    await db
      .update(eventSeries)
      .set({ dayVariants: [{ weekday: weekdayOf(HAND), details: own }] })
      .where(eq(eventSeries.id, seriesId))

    // A bare weekday takes the series' own blocks again.
    await changeRule(seriesId, {
      dayVariants: [{ weekday: weekdayOf(HAND) }],
      details: [...FRIENDS.details],
    })

    expect(await rowsOn(seriesId, HAND)).toEqual([
      // n1 was off on that weekday, so the save opens it on an upcoming row there;
      // n2 was on, so it stays off as set by hand.
      '18: private location description n1',
      `22: private location description${opened}`,
    ])
  })
})

describe('a fixed session', () => {
  const byHand = { [HAND]: { fixed: true, visibility: 'private' as const } }
  const OWN = '22: private location description n1 n2'

  it('holds its day, so a new time puts none beside it', async () => {
    const seriesId = await seedSeries({ byHand })

    await changeRule(seriesId)

    expect(await rowsOn(seriesId, HAND)).toEqual([OWN])
  })
})

describe('a session kept when it was read, and removed by the save', () => {
  it('writes nothing when its sharing changed in between', async () => {
    const seriesId = await seedSeries({ checkedIn: [HAND] })
    const { id } = await sessionOn(seriesId, HAND)
    const ran = justBefore('update "event_series"', async () => {
      await db.delete(checkIns).where(eq(checkIns.eventId, id))
      await db.update(events).set({ visibility: 'private' }).where(eq(events.id, id))
    })

    expect(await updateSeriesFor(OWNER, { id: seriesId, startMinutes: NEW_START_MINUTES })).toEqual(
      { error: SERIES_CHANGED },
    )

    expect(ran()).toBe(true)
    expect((await sessionOn(seriesId, HAND)).id).toBe(id)
  })
})

describe('a session removable when it was read, and kept by the save', () => {
  const STRICT = 'private location description n1 n2'

  it.each([
    [
      'a check-in',
      (id: string, seriesId: string) =>
        db.insert(checkIns).values({
          userId: OWNER,
          eventId: id,
          seriesId,
          occurredAt: at(HAND, START_HOUR),
          results: [{ itemId: 'warm-up', status: 'done' }],
        }),
    ],
    ['a lock', (id: string) => db.update(events).set({ fixed: true }).where(eq(events.id, id))],
  ])('%s in between: the new one beside it is as private', async (_, keep) => {
    const seriesId = await seedSeries({ byHand: { [HAND]: { visibility: 'private' } } })
    const { id } = await sessionOn(seriesId, HAND)
    const ran = justBefore('update "event_series"', () => keep(id, seriesId))

    await changeRule(seriesId)

    expect(ran()).toBe(true)
    expect(await rowsOn(seriesId, HAND)).toEqual([`18: ${STRICT}`, `22: ${STRICT}`])
    expect(await rowsOn(seriesId, PLAIN)).toEqual([`18: ${ALL}`])
  })
})

describe('days that are not rebuilt one for one', () => {
  // The save removes it, so its change there holds nothing up.
  it('a session changed in between goes through when the new rule skips its day', async () => {
    const seriesId = await seedSeries()
    const { id } = await sessionOn(seriesId, HAND)
    const ran = justBefore('update "event_series"', () =>
      db.update(events).set({ visibility: 'private' }).where(eq(events.id, id)),
    )

    await changeRule(seriesId, { freq: 'weekly', weekdays: [weekdayOf(DAY_AFTER)] })

    expect(ran()).toBe(true)
    expect(await rowsOn(seriesId, HAND)).toEqual([])
    expect(await rowsOn(seriesId, DAY_AFTER)).toEqual([`18: ${ALL}`])
  })

  it('a day the new rule no longer has goes, and its sharing reaches no other day', async () => {
    const seriesId = await seedSeries({ byHand: { [HAND]: { visibility: 'private' } } })

    await changeRule(seriesId, { freq: 'weekly', weekdays: [weekdayOf(DAY_AFTER)] })

    const upcoming = (await sessionsOf(seriesId)).filter((row) => dayOf(row.startAt!) > 0)
    expect(upcoming.map((row) => dayOf(row.startAt!))).not.toContain(HAND)
    expect(upcoming.length).toBeGreaterThan(1)
    expect(new Set(upcoming.map((row) => row.visibility))).toEqual(new Set(['friends']))
  })

  it('the last planned session is as private as the one 22 hours after it on its day', async () => {
    const seriesId = await seedSeries({ byHand: { [HAND]: { visibility: 'private' } } })

    // Nothing is planned after 00:00 on that day, so only the reach finds its 22:00.
    await changeRule(seriesId, { startMinutes: 0, until: at(HAND, 12) })

    expect(await rowsOn(seriesId, HAND)).toEqual(['00: private location description n1 n2'])
    expect(dayOf((await sessionsOf(seriesId)).at(-1)!.startAt!)).toBe(HAND)
  })

  it('the first planned session is as private as the one 22 hours before it on its day', async () => {
    const seriesId = await seedSeries()
    await changeRule(seriesId, { startMinutes: 0 })
    const { id } = await sessionOn(seriesId, EDITED)
    await db.update(events).set({ visibility: 'private' }).where(eq(events.id, id))

    // Nothing is planned before 22:00 on that day, so only the reach finds its 00:00.
    await changeRule(seriesId, {
      freq: 'weekly',
      weekdays: [weekdayOf(EDITED)],
      startMinutes: 22 * 60,
    })

    expect(await rowsOn(seriesId, EDITED)).toEqual(['22: private location description n1 n2'])
    expect(await sharesOn(seriesId, [HAND])).toEqual({ [HAND]: ALL })
    const upcoming = (await sessionsOf(seriesId)).filter(({ startAt }) => startAt! > new Date())
    expect(dayOf(upcoming[0]!.startAt!)).toBe(EDITED)
  })

  it('"Every <Weekday>" leaves the other weekdays’ sessions as they were', async () => {
    const seriesId = await seedSeries({ byHand: { [DAY_AFTER]: { visibility: 'private' } } })
    const before = await sessionOn(seriesId, DAY_AFTER)

    await REBUILDS[1].rebuild(seriesId)

    expect(await sessionOn(seriesId, DAY_AFTER)).toEqual(before)
    expect(before.startAt).toEqual(at(DAY_AFTER, START_HOUR))
  })
})
