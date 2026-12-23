// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'

vi.mock('@/db', async () => {
  const { drizzle } = await import('drizzle-orm/pg-proxy')
  return { db: drizzle(async () => ({ rows: [] })) }
})

import { localDayKeys } from '@/lib/series-generation'
import {
  addStarts,
  heldInstants,
  releasedOverrideSlots,
  releasedRowStarts,
} from './released-starts'

const A = new Date('2027-03-08T12:00:00Z')
const B = new Date('2027-03-10T12:00:00Z')

describe('addStarts', () => {
  it('groups the starts by series, beside those already there, and skips a row with neither', () => {
    const into = new Map([['s1', new Set([A.getTime()])]])
    addStarts(into, [
      { seriesId: 's1', startAt: B },
      { seriesId: 's2', startAt: A },
      { seriesId: null, startAt: A },
      { seriesId: 's3', startAt: null },
    ])
    expect(into).toEqual(
      new Map([
        ['s1', new Set([A.getTime(), B.getTime()])],
        ['s2', new Set([A.getTime()])],
      ]),
    )
  })
})

describe('heldInstants', () => {
  /** Saturday to Monday, 00:00 to 23:59 in New York, over the night its clocks go forward. */
  const SPAN = {
    startAt: new Date('2027-03-13T05:00:00Z'),
    endAt: new Date('2027-03-16T03:59:00Z'),
    allDay: true,
  }

  it.each(['America/New_York', 'America/Los_Angeles', 'Europe/Rome'])(
    'gives each day an all-day row covers, read in %s',
    (zone) => {
      const days = localDayKeys(
        zone,
        heldInstants(SPAN).map((at) => at.getTime()),
      )
      expect(days).toEqual(
        localDayKeys(
          'UTC',
          [13, 14, 15].map((day) => Date.UTC(2027, 2, day)),
        ),
      )
    },
  )

  it('gives a timed row, or one with no end, its start alone', () => {
    expect(heldInstants({ ...SPAN, allDay: false })).toEqual([SPAN.startAt])
    expect(heldInstants({ ...SPAN, endAt: null })).toEqual([SPAN.startAt])
    expect(heldInstants({ ...SPAN, startAt: null })).toEqual([])
  })
})

// What the reads find is pinned on Postgres (google-import-sync.pg.test.ts, #900).
describe('the reads of what an ended copy of a meeting still fills (#900)', () => {
  it('leave out a deselected calendar’s series, and read one user’s rows alone', () => {
    for (const query of [releasedRowStarts('user-1'), releasedOverrideSlots('user-1')]) {
      const { sql, params } = query.toSQL()
      expect(sql).toContain('"released"."user_id" = "google_event_links"."user_id"')
      expect(sql).toContain('"released"."released_at" is not null')
      expect(sql).toContain('"released"."etag" <> ')
      expect(params).toContain('deselected')
      expect(params).toContain('user-1')
    }
  })

  it('read the fixed rows alone when asked, for the slots that hold a whole day', () => {
    expect(releasedRowStarts('user-1', 'fixed').toSQL().sql).toContain('"events"."fixed" = ')
    expect(releasedRowStarts('user-1').toSQL().sql).not.toContain('"events"."fixed" = ')
  })
})
