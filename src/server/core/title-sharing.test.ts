// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The days a save tells sessions apart by, as the SQL it sends. Postgres proof:
// tests/integration/series-zone-names.pg.test.ts and series-title-days.pg.test.ts.

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return { db: drizzle(async () => ({ rows: [] })) }
})

import { sql, type SQL, type SQLWrapper } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { events } from '@/db/schema'
import type { SlotTimes } from '@/lib/series-slots'
import {
  movedOnItsDay,
  movingStarts,
  startOnItsDay,
  staysOnDay,
  titlesDiffer,
  titleSharing,
} from '@/server/core/title-sharing'

beforeEach(() => {
  vi.resetAllMocks()
})

const NEW_YORK = 'America/New_York'
const NOW = new Date('2027-01-05T09:30:00.000Z')
/** Weeks past the usual horizon. */
const FAR = Date.parse('2027-06-01T12:00:00.000Z')

function query(statement: SQL): { readonly text: string; readonly params: readonly unknown[] } {
  const { sql: text, params } = new PgDialect().sqlToQuery(statement)
  return { text, params }
}

/** The bounds and offsets the step sends, for a save of a series in `zone`. */
function sent(zone: string, startsMs: readonly (number | null)[]): unknown[] {
  const { before } = titleSharing({
    userId: 'user-a',
    seriesId: 'series-a',
    before: {
      title: 'Gym',
      slots: [],
      dayVariants: [],
      details: [],
      locationVisible: true,
      descriptionVisible: true,
    } as unknown as Parameters<typeof titleSharing>[0]['before'],
    zone,
    now: NOW,
    startsMs,
  })
  const { text, params } = query((before[0] as unknown as SQLWrapper).getSQL())
  const at = Number(/\(\$(\d+)::int\[\]\)\[width_bucket\(/.exec(text)![1])
  expect(text).not.toContain('at time zone')
  expect(params).not.toContain(zone)
  return params.slice(at - 1, at + 1)
}

describe('the offsets a save tells days by', () => {
  it('reach from before now to past the last session, each change named', () => {
    expect(sent(NEW_YORK, [FAR, null])).toEqual([
      '{-18000,-14400}',
      '{2027-01-04T08:30:00.000Z,2027-03-14T07:00:00.000Z,2027-07-03T13:00:00.000Z}',
    ])
  })

  it('reach back to an earlier session the save names', () => {
    expect(sent(NEW_YORK, [Date.parse('2026-10-20T12:00:00.000Z')])).toEqual([
      '{-14400,-18000,-14400}',
      expect.stringMatching(
        /^\{2026-10-19T11:00:00\.000Z,2026-11-01T06:00:00\.000Z,2027-03-14T07:00:00\.000Z,/,
      ),
    ])
  })

  it('hold on past fifty years either way', () => {
    const [seconds, bounds] = sent('Asia/Kathmandu', [Date.UTC(2400, 0), Date.UTC(1700, 0)])
    expect(seconds).toMatch(/^\{19800,20700\}$/)
    expect(bounds).toMatch(/^\{-infinity,1985-12-31T18:30:00\.000Z,infinity\}$/)
  })

  it('read a zone nobody knows as UTC', () => {
    expect(sent('Bogus/Zone', [])[0]).toBe('{0}')
  })
})

describe('staysOnDay', () => {
  const HOUR_MS = 3_600_000

  it.each([
    ['an hour later in the morning', NEW_YORK, '2027-01-06T15:00Z', 1, true],
    ['onto midnight', NEW_YORK, '2027-01-07T04:00Z', 1, false],
    ['to a millisecond before midnight', NEW_YORK, '2027-01-07T03:59:59.999Z', 1, true],
    ['back onto midnight', NEW_YORK, '2027-01-06T06:00Z', -1, true],
    ['back past midnight', NEW_YORK, '2027-01-06T05:59Z', -1, false],
    ['a whole day', NEW_YORK, '2027-01-06T15:00Z', 24, false],
    // Clocks change on 14 March and 7 November 2027 in New York, and on 3 October in Sydney.
    ['to 21:00 the day the clocks change', NEW_YORK, '2027-03-15T00:00Z', 1, false],
    ['to 20:59 that day', NEW_YORK, '2027-03-14T23:59Z', 1, true],
    ['to 02:59 the day they go back', NEW_YORK, '2027-11-07T07:29Z', 0.5, false],
    ['to 03:00 the day they go back', NEW_YORK, '2027-11-07T07:30Z', 0.5, true],
    ['to 21:00 the day Sydney’s change', 'Australia/Sydney', '2027-10-03T09:00Z', 1, false],
    ['to 20:59 that day in Sydney', 'Australia/Sydney', '2027-10-03T08:59Z', 1, true],
  ] as const)('%s', (_case, zone, start, hours, stays) => {
    expect(staysOnDay(zone, Date.parse(start), hours * HOUR_MS)).toBe(stays)
  })
})

describe('titlesDiffer', () => {
  const series = (changes: Partial<SlotTimes> = {}): SlotTimes => ({
    title: 'Gym',
    startMinutes: 540,
    durationMin: 60,
    slots: [],
    dayVariants: [],
    ...changes,
  })
  const evening = { slot: 1, startMinutes: 1080, durationMin: 60 }

  it.each([
    ['the same series', {}, {}, false],
    ['another time of day', {}, { startMinutes: 600 }, false],
    ['a new title', {}, { title: 'Swim' }, true],
    ['a weekday given one', {}, { dayVariants: [{ weekday: 1, title: 'Swim' }] }, true],
    ['a weekday given the series’ own', {}, { dayVariants: [{ weekday: 1, title: 'Gym' }] }, false],
    ['a time given one', { slots: [evening] }, { slots: [{ ...evening, title: 'Walk' }] }, true],
    ['a time added', {}, { slots: [evening] }, true],
  ] as const)('%s', (_case, before, after, differs) => {
    expect(
      titlesDiffer(series(before as Partial<SlotTimes>), series(after as Partial<SlotTimes>)),
    ).toBe(differs)
  })
})

describe('a start written without the step', () => {
  const reach = { zone: NEW_YORK, now: NOW, startsMs: [null] }
  /** 22:00 on 6 January in New York, the next day in UTC. */
  const START = new Date('2027-01-07T03:00:00.000Z')
  const JANUARY_6 = Date.UTC(2027, 0, 6) / 86_400_000

  it('is held to the local day it was read on', () => {
    const { text, params } = query(startOnItsDay(reach, START))
    expect(text).toMatch(/^\$1::timestamptz \+ interval '0' \* \(1 \/ \(floor\(.*\)::int\)$/)
    expect(text).not.toContain('"title"')
    expect(text).not.toContain('at time zone')
    expect(params[0]).toBe(START.toISOString())
    expect(params.at(-1)).toBe(JANUARY_6)
    expect(params).not.toContain(NEW_YORK)
  })

  it('is held to the title too when given one', () => {
    const { text, params } = query(startOnItsDay(reach, START, 'Gym'))
    expect(text).toMatch(/ is not distinct from \$\d+::int and "events"\."title" = \$\d+\)::int\)$/)
    expect(params.slice(-2)).toEqual([JANUARY_6, 'Gym'])
  })

  it('tells the day by the offset in force then, the first change known included', () => {
    // 23:30 on 6 July by summer time, 22:30 by the offset the reach begins with.
    const summer = new Date('2027-07-07T03:30:00.000Z')
    const { params } = query(
      startOnItsDay(
        { ...reach, startsMs: [summer.getTime()] },
        new Date('2027-07-07T04:30:00.000Z'),
      ),
    )
    expect(params.at(-1)).toBe(Date.UTC(2027, 6, 7) / 86_400_000)
  })

  it('of a start before all the reach goes by its first offset', () => {
    const before = new Date('2026-06-02T04:30:00.000Z')
    const { params } = query(startOnItsDay(reach, before))
    expect(params.at(-1)).toBe(Date.UTC(2026, 5, 1) / 86_400_000)
  })

  it('works a moved one out once, and holds it to the day of the stored one', () => {
    const moved = sql`${events.startAt} + interval '1 hour'`
    const { text } = query(movedOnItsDay(reach, moved))
    expect(text.split(`"events"."start_at" + interval '1 hour'`)).toHaveLength(2)
    expect(text).toMatch(
      /^\(select landing\.at \+ interval '0' \* .* from \(select .* as at offset 0\) as landing\)$/,
    )
  })
})

describe('movingStarts', () => {
  it.each([true, false])('asks for the owner’s own sessions, freed ones too: %s', (unfixes) => {
    const { text, params } = query(movingStarts('series-a', 'user-a', NOW, unfixes))
    expect(text).toContain('other.series_id = $1 and other.user_id = $2')
    expect(params).toEqual(['series-a', 'user-a', NOW.toISOString(), unfixes])
  })
})
