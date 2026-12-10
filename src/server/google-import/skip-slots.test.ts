import { describe, expect, it, vi } from 'vitest'

const mockWhere = vi.hoisted(() => vi.fn())
const mockLeftJoin = vi.hoisted(() => vi.fn(() => ({ where: mockWhere })))
const mockLinkWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() => vi.fn(() => ({ leftJoin: mockLeftJoin, where: mockLinkWhere })))
vi.mock('@/db', () => ({ db: { select: vi.fn(() => ({ from: mockFrom })) } }))

import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { googleEventLinks } from '@/db/schema'
import { foldSkipSlots, importedSkipSlots, notLinked } from './skip-slots'

/** A condition as the text Postgres would get. */
function rendered(condition: SQL): string {
  return new PgDialect().sqlToQuery(condition).sql
}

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
    // Any link, whatever its kind, state or calendar, as the sync's own series clear reads it.
    expect(rendered(mockLinkWhere.mock.calls[0]![0] as SQL)).toBe(
      '"google_event_links"."event_id" = "events"."id"',
    )
  })
})
