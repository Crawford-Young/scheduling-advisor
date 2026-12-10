import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockWhere = vi.hoisted(() => vi.fn())
const mockLeftJoin = vi.hoisted(() => vi.fn(() => ({ where: mockWhere })))
const mockInnerJoin = vi.hoisted(() => vi.fn(() => ({ leftJoin: mockLeftJoin })))
const mockLinkWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() =>
  vi.fn(() => ({ innerJoin: mockInnerJoin, leftJoin: mockLeftJoin, where: mockLinkWhere })),
)
vi.mock('@/db', () => ({ db: { select: vi.fn(() => ({ from: mockFrom })) } }))

import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks } from '@/db/schema'
import {
  foldSkipSlots,
  importedSkipSlots,
  linked,
  linkedStartsAfter,
  notLinked,
  type SkipSlotRow,
} from './skip-slots'

/** A condition as the text Postgres would get. */
function rendered(condition: SQL): string {
  return new PgDialect().sqlToQuery(condition).sql
}

/** The link subquery's own condition: a link of the row's own user, to the row. */
const LINK_TO_THE_ROW = [
  '("google_event_links"."user_id" = "events"."user_id"',
  ' and "google_event_links"."event_id" = "events"."id")',
].join('')

beforeEach(() => {
  vi.clearAllMocks()
})

const A = new Date('2027-01-11T12:00:00Z')
const B = new Date('2027-01-13T12:00:00Z')
const EX = '2026-12-25T12:00:00.000Z'

/** A joined row of a series never moved in Cybond, in UTC. */
function row(fields: Partial<SkipSlotRow> & Pick<SkipSlotRow, 'seriesId'>): SkipSlotRow {
  return {
    exdates: [],
    originalStartAt: null,
    timeZone: 'UTC',
    startMinutes: 0,
    importOffsetMin: 0,
    ...fields,
  }
}

const HOUR_MIN = 60
const DAY_MIN = 24 * HOUR_MIN

describe('foldSkipSlots', () => {
  it("gathers each series' EXDATEs and its cancelled and overridden slots", () => {
    const slots = foldSkipSlots([
      row({ seriesId: 's1', exdates: [EX], originalStartAt: A }),
      row({ seriesId: 's1', exdates: [EX], originalStartAt: B }),
      row({ seriesId: 's2' }),
    ])
    expect(slots.get('s1')).toEqual(new Set([Date.parse(EX), A.getTime(), B.getTime()]))
    expect(slots.get('s2')).toEqual(new Set())
  })

  it('drops a stored EXDATE that is not an instant', () => {
    const slots = foldSkipSlots([row({ seriesId: 's1', exdates: ['nope', 7] })])
    expect(slots.get('s1')).toEqual(new Set())
  })

  it('reads a stored exdates that is not an array as none', () => {
    const slots = foldSkipSlots([row({ seriesId: 's1', exdates: { 0: EX }, originalStartAt: A })])
    expect(slots.get('s1')).toEqual(new Set([A.getTime()]))
  })

  it("moves every slot of a series moved in Cybond by its offset, the move's way (#474)", () => {
    // An "All in series" move an hour later: Google's 12:00 slots are 13:00 now.
    const slots = foldSkipSlots([
      row({ seriesId: 's1', exdates: [EX], originalStartAt: A, importOffsetMin: HOUR_MIN }),
    ])
    expect(slots.get('s1')).toEqual(
      new Set([Date.parse('2026-12-25T13:00:00.000Z'), Date.parse('2027-01-11T13:00:00Z')]),
    )
  })

  it("moves a slot on the series' own wall clock, across a DST night (#474)", () => {
    // Saturday 06:00 EST, moved to Sunday: 06:00 EDT, 23 real hours later.
    const saturday = new Date('2027-03-13T11:00:00Z')
    const slots = foldSkipSlots([
      row({
        seriesId: 's1',
        exdates: [saturday.toISOString()],
        timeZone: 'America/New_York',
        importOffsetMin: DAY_MIN,
      }),
    ])
    expect(slots.get('s1')).toEqual(new Set([Date.parse('2027-03-14T10:00:00Z')]))
  })

  it('moves a slot in the spring-forward gap from the rule’s own time, as it generates (#497)', () => {
    // A 02:30 rule's EXDATE stands at the gap's end, 03:00 EDT; the rule moved
    // an hour (now 03:30) generates 03:30 EDT that day, not 04:00.
    const slots = foldSkipSlots([
      row({
        seriesId: 's1',
        exdates: ['2027-03-14T07:00:00.000Z'],
        timeZone: 'America/New_York',
        startMinutes: 3 * HOUR_MIN + 30,
        importOffsetMin: HOUR_MIN,
      }),
    ])
    expect(slots.get('s1')).toEqual(new Set([Date.parse('2027-03-14T07:30:00Z')]))
  })

  it('reads a series with no zone as UTC, as the move does', () => {
    const slots = foldSkipSlots([
      row({ seriesId: 's1', originalStartAt: A, timeZone: null, importOffsetMin: -HOUR_MIN }),
    ])
    expect(slots.get('s1')).toEqual(new Set([Date.parse('2027-01-11T11:00:00Z')]))
  })
})

describe('importedSkipSlots', () => {
  it("reads the user's series masters joined to their series and children, once", async () => {
    mockWhere.mockResolvedValueOnce([row({ seriesId: 's1', exdates: [EX], originalStartAt: A })])
    const slots = await importedSkipSlots('user-1')
    expect(slots.get('s1')?.size).toBe(2)
    expect(mockWhere).toHaveBeenCalledTimes(1)
  })

  it("reads each series' zone, offset and rule time, for where the moved rule generates", async () => {
    mockWhere.mockResolvedValueOnce([])
    await importedSkipSlots('user-1')
    expect(db.select).toHaveBeenCalledWith(
      expect.objectContaining({
        timeZone: eventSeries.timeZone,
        startMinutes: eventSeries.startMinutes,
        importOffsetMin: eventSeries.importOffsetMin,
      }),
    )
  })

  it("joins each master to its own user's series, for the offset and the zone", async () => {
    mockWhere.mockResolvedValueOnce([])
    await importedSkipSlots('user-1')
    expect(mockInnerJoin).toHaveBeenCalledWith(eventSeries, expect.anything())
    const on = (mockInnerJoin.mock.calls[0] as unknown as [unknown, SQL])[1]
    expect(rendered(on)).toBe(
      [
        '("event_series"."id" = "google_event_links"."series_id"',
        ' and "event_series"."user_id" = "google_event_links"."user_id")',
      ].join(''),
    )
  })
})

describe('notLinked', () => {
  it('is NOT EXISTS a link whose event is the row of the statement it sits in', () => {
    mockLinkWhere.mockReturnValueOnce(sql.raw('(the link subquery)'))

    const condition = notLinked()

    expect(rendered(condition)).toBe('not exists (the link subquery)')
    expect(mockFrom).toHaveBeenLastCalledWith(googleEventLinks)
    // Any link of the row's own user, whatever its kind, state or calendar
    // (bound to the user as manage.ts's kept-link read is).
    expect(rendered(mockLinkWhere.mock.calls[0]![0] as SQL)).toBe(LINK_TO_THE_ROW)
  })
})

describe('linked', () => {
  it('is EXISTS the very link subquery notLinked negates, so the two split every row', () => {
    mockLinkWhere.mockReturnValueOnce(sql.raw('(the link subquery)'))

    const condition = linked()

    expect(rendered(condition)).toBe('exists (the link subquery)')
    expect(mockFrom).toHaveBeenLastCalledWith(googleEventLinks)
    expect(rendered(mockLinkWhere.mock.calls[0]![0] as SQL)).toBe(LINK_TO_THE_ROW)
  })
})

describe('linkedStartsAfter', () => {
  const AFTER = new Date('2027-01-10T00:00:00Z')

  it('answers the instants of the series’ upcoming pending events a link points at', async () => {
    mockLinkWhere
      .mockReturnValueOnce(sql.raw('(the link subquery)'))
      .mockResolvedValueOnce([{ startAt: A }, { startAt: B }, { startAt: null }])

    const starts = await linkedStartsAfter('user-1', 'series-1', AFTER)

    expect(starts).toEqual(new Set([A.getTime(), B.getTime()]))
    expect(mockFrom.mock.calls).toEqual([[events], [googleEventLinks]])
    expect(mockLinkWhere).toHaveBeenCalledTimes(2)
  })

  it('reads exactly the rows a rule edit’s DELETE keeps for their link: the user’s, this series’', async () => {
    mockLinkWhere.mockReturnValueOnce(sql.raw('(the link subquery)')).mockResolvedValueOnce([])

    await linkedStartsAfter('user-1', 'series-1', AFTER)

    // The subquery is `notLinked`'s own, under EXISTS.
    expect(rendered(mockLinkWhere.mock.calls[0]![0] as SQL)).toBe(LINK_TO_THE_ROW)
    const query = new PgDialect().sqlToQuery(mockLinkWhere.mock.calls[1]![0] as SQL)
    expect(query.sql).toBe(
      [
        '("events"."user_id" = $1 and "events"."series_id" = $2',
        ' and "events"."status" = $3 and "events"."start_at" > $4',
        ' and exists (the link subquery))',
      ].join(''),
    )
    expect(query.params).toEqual(['user-1', 'series-1', 'pending', AFTER.toISOString()])
  })

  it('answers an empty set for a series with no linked event', async () => {
    mockLinkWhere.mockReturnValueOnce(sql.raw('(the link subquery)')).mockResolvedValueOnce([])

    expect(await linkedStartsAfter('user-1', 'series-1', AFTER)).toEqual(new Set())
  })
})
