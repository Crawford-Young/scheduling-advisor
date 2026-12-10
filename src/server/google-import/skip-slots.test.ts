import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockWhere = vi.hoisted(() => vi.fn())
const mockLeftJoin = vi.hoisted(() => vi.fn(() => ({ where: mockWhere })))
const mockLinkWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn(() => ({ leftJoin: mockLeftJoin, where: mockLinkWhere })))
vi.mock('@/db', () => ({ db: { select: vi.fn(() => ({ from: mockFrom })) } }))

import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { events, googleEventLinks } from '@/db/schema'
import { foldSkipSlots, importedSkipSlots, linkedStartsAfter, notLinked } from './skip-slots'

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

describe('foldSkipSlots', () => {
  it("gathers each series' EXDATEs and its cancelled and overridden slots", () => {
    const slots = foldSkipSlots([
      { seriesId: 's1', exdates: [EX], originalStartAt: A },
      { seriesId: 's1', exdates: [EX], originalStartAt: B },
      { seriesId: 's2', exdates: [], originalStartAt: null },
    ])
    expect(slots.get('s1')).toEqual(new Set([Date.parse(EX), A.getTime(), B.getTime()]))
    expect(slots.get('s2')).toEqual(new Set())
  })

  it('drops a stored EXDATE that is not an instant', () => {
    const slots = foldSkipSlots([{ seriesId: 's1', exdates: ['nope', 7], originalStartAt: null }])
    expect(slots.get('s1')).toEqual(new Set())
  })

  it('reads a stored exdates that is not an array as none', () => {
    const slots = foldSkipSlots([{ seriesId: 's1', exdates: { 0: EX }, originalStartAt: A }])
    expect(slots.get('s1')).toEqual(new Set([A.getTime()]))
  })

  it('leaves out a master whose series was deleted (its link has no target)', () => {
    const slots = foldSkipSlots([{ seriesId: null, exdates: [EX], originalStartAt: A }])
    expect(slots.size).toBe(0)
  })
})

describe('importedSkipSlots', () => {
  it("reads the user's series masters joined to their children, once", async () => {
    mockWhere.mockResolvedValueOnce([{ seriesId: 's1', exdates: [EX], originalStartAt: A }])
    const slots = await importedSkipSlots('user-1')
    expect(slots.get('s1')?.size).toBe(2)
    expect(mockWhere).toHaveBeenCalledTimes(1)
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
