import { beforeEach, describe, expect, it, vi } from 'vitest'

const mockWhere = vi.hoisted(() => vi.fn())
const mockLeftJoin = vi.hoisted(() => vi.fn(() => ({ where: mockWhere })))
/** The kept instance rows' read (#904): its second join, then its WHERE. */
const mockKeptWhere = vi.hoisted(() =>
  vi.fn<(where: unknown) => Promise<unknown[]>>(async () => []),
)
const mockKeptJoin = vi.hoisted(() => vi.fn(() => ({ where: mockKeptWhere })))
const mockInnerJoin = vi.hoisted(() =>
  vi.fn(() => ({ leftJoin: mockLeftJoin, innerJoin: mockKeptJoin })),
)
const mockLinkWhere = vi.hoisted(() => vi.fn())
const mockFrom = vi.hoisted(() =>
  vi.fn(() => ({ innerJoin: mockInnerJoin, leftJoin: mockLeftJoin, where: mockLinkWhere })),
)
const mockReleasedRows = vi.hoisted(() => vi.fn().mockResolvedValue([]))
const mockReleasedOverrides = vi.hoisted(() => vi.fn().mockResolvedValue([]))
vi.mock('./released-starts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./released-starts')>()),
  releasedRowStarts: mockReleasedRows,
  releasedOverrideSlots: mockReleasedOverrides,
}))
vi.mock('@/db', () => ({ db: { select: vi.fn(() => ({ from: mockFrom })) } }))

import { sql, type SQL } from 'drizzle-orm'
import { PgDialect } from 'drizzle-orm/pg-core'
import { db } from '@/db'
import { events, eventSeries, googleEventLinks } from '@/db/schema'
import { generateSeriesSeeds, skippedDays, type GenerationSeries } from '@/lib/series-generation'
import {
  foldSkipSlots,
  importedAllDaySpans,
  importedFixedRows,
  importedSkipSlots,
  keptInstanceStarts,
  linked,
  linkedStartsAfter,
  notLinked,
  seriesNotLinked,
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
    masterState: 'active',
    exdates: [],
    originalStartAt: null,
    childEventId: null,
    startsAt: null,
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

describe('foldSkipSlots: a detached master (#482)', () => {
  it('keeps only the slots a child’s row still stands in for', () => {
    const detached = { seriesId: 's1', masterState: 'detached' as const, exdates: [EX] }
    const slots = foldSkipSlots([
      row({ ...detached, originalStartAt: A, childEventId: 'override-row' }),
      row({ ...detached, originalStartAt: B }),
    ])
    expect(slots.get('s1')).toEqual(new Set([A.getTime()]))
  })

  it('reads a detached master with no child as a series with no skipped slot', () => {
    const slots = foldSkipSlots([row({ seriesId: 's1', masterState: 'detached', exdates: [EX] })])
    expect(slots.get('s1')).toEqual(new Set())
  })

  it('still skips an active master’s child whose row is gone, as before', () => {
    const slots = foldSkipSlots([row({ seriesId: 's1', exdates: [EX], originalStartAt: A })])
    expect(slots.get('s1')).toEqual(new Set([Date.parse(EX), A.getTime()]))
  })
})

describe('foldSkipSlots: only a slot on the rule’s own time skips (#756)', () => {
  const NY = 'America/New_York'
  // Google's master: daily at 09:00 New York, first on Saturday 24 October (EDT).
  const STARTS_AT = new Date('2026-10-24T13:00:00Z')
  // An RDATE on a rule day at another time: Thursday 3 December, 15:00 EST.
  const RDATE = new Date('2026-12-03T20:00:00Z')
  // Google's exception of Friday 4 December's 09:00 EST occurrence.
  const EXCEPTION = new Date('2026-12-04T14:00:00Z')
  const RULE_MINUTES = 9 * HOUR_MIN
  const EDITED_MINUTES = 10 * HOUR_MIN

  /** The master's two children, as the sweep reads them, on a series stored as `fields` says. */
  function children(fields: Partial<SkipSlotRow> = {}): SkipSlotRow[] {
    const base = { seriesId: 's1', timeZone: NY, startsAt: STARTS_AT, startMinutes: RULE_MINUTES }
    return [
      row({ ...base, originalStartAt: RDATE, ...fields }),
      row({ ...base, originalStartAt: EXCEPTION, ...fields }),
    ]
  }

  function series(startMinutes: number): GenerationSeries {
    return {
      title: 'Walk',
      description: null,
      location: null,
      color: null,
      visibility: 'private',
      locationVisible: false,
      descriptionVisible: false,
      tracked: false,
      weeklyTarget: null,
      fixed: false,
      remindMinutesBefore: null,
      details: [],
      freq: 'daily',
      weekdays: null,
      dayOfMonth: null,
      nthOrdinal: null,
      nthWeekday: null,
      month: null,
      startMinutes,
      durationMin: 30,
      timeZone: NY,
      until: null,
      generatedThrough: new Date('2026-12-01T00:00:00Z'),
      slots: [],
      dayVariants: [],
    }
  }

  /**
   * The starts a sweep or a rule edit generates from 1 to 6 December, given the
   * folded slots: as instants and as local days, as src/server/generation.ts passes them.
   */
  function generated(startMinutes: number, rows: readonly SkipSlotRow[]): string[] {
    const slots = foldSkipSlots(rows).get('s1')
    return generateSeriesSeeds({
      series: series(startMinutes),
      window: { from: new Date('2026-12-01T00:00:00Z'), to: new Date('2026-12-06T00:00:00Z') },
      existingStartAtMs: slots,
      skipLocalDays: skippedDays(NY, slots),
    }).map((seed) => seed.startAt.toISOString())
  }

  it('skips an exception’s rule slot but not an RDATE’s slot off the rule’s time', () => {
    expect(foldSkipSlots(children()).get('s1')).toEqual(new Set([EXCEPTION.getTime()]))
  })

  it('a sweep keeps the rule occurrence on an RDATE’s day and skips the exception’s', () => {
    const starts = generated(RULE_MINUTES, children())
    expect(starts).toContain('2026-12-03T14:00:00.000Z')
    expect(starts).not.toContain('2026-12-04T14:00:00.000Z')
  })

  it('a rule edit to 10:00 keeps the RDATE’s day and still empties the exception’s (#518)', () => {
    // The edit moved the rule, not the series' first start: Google's time is read from that.
    const starts = generated(EDITED_MINUTES, children({ startMinutes: EDITED_MINUTES }))
    expect(starts).toContain('2026-12-03T15:00:00.000Z')
    expect(starts).not.toContain('2026-12-04T15:00:00.000Z')
  })

  it('reads Google’s time back from a series moved in Cybond by its offset (#474)', () => {
    // "All in series" an hour later moved the first start and the rule with it.
    const moved = children({
      startsAt: new Date(STARTS_AT.getTime() + HOUR_MIN * 60_000),
      startMinutes: EDITED_MINUTES,
      importOffsetMin: HOUR_MIN,
    })
    expect(foldSkipSlots(moved).get('s1')).toEqual(
      new Set([Date.parse('2026-12-04T15:00:00.000Z')]),
    )
  })

  it('reads a series with no zone in UTC', () => {
    const rows = [
      row({ seriesId: 's1', timeZone: null, startsAt: B, originalStartAt: A }),
      row({ seriesId: 's1', timeZone: null, startsAt: B, originalStartAt: new Date(EX) }),
    ]
    expect(foldSkipSlots(rows).get('s1')).toEqual(new Set([A.getTime(), Date.parse(EX)]))
    const off = row({ seriesId: 's1', timeZone: null, startsAt: B, originalStartAt: RDATE })
    expect(foldSkipSlots([off]).get('s1')).toEqual(new Set())
  })

  it('skips an EXDATE on the rule’s time but not one cancelling an RDATE off it', () => {
    // Friday 4 December's 09:00 EST occurrence, and the 15:00 EST RDATE of Thursday 3 December.
    const exdates = [EXCEPTION.toISOString(), RDATE.toISOString()]
    const rows = [row({ seriesId: 's1', timeZone: NY, startsAt: STARTS_AT, exdates })]
    expect(foldSkipSlots(rows).get('s1')).toEqual(new Set([EXCEPTION.getTime()]))
  })

  it('a sweep keeps the rule occurrence on the day of a cancelled RDATE', () => {
    const exdates = [RDATE.toISOString()]
    const rows = [row({ seriesId: 's1', timeZone: NY, startsAt: STARTS_AT, exdates })]
    expect(generated(RULE_MINUTES, rows)).toContain('2026-12-03T14:00:00.000Z')
  })

  it('keeps every EXDATE of a series with no first start, as before', () => {
    const rows = [row({ seriesId: 's1', timeZone: NY, exdates: [RDATE.toISOString()] })]
    expect(foldSkipSlots(rows).get('s1')).toEqual(new Set([RDATE.getTime()]))
  })
})

describe('foldSkipSlots: a first start in a spring-forward gap (#756, #616)', () => {
  const NY = 'America/New_York'
  // Google: daily 01:30 New York from Sunday 14 March 2027, the spring-forward day.
  // "All in series" an hour later: 02:30 is skipped that day, so the first
  // start stands at the gap's end, 03:00 EDT, as generation resolves it.
  const MOVED_START = new Date('2027-03-14T07:00:00Z')
  // Google's exception of Saturday 20 March's 01:30 EDT occurrence.
  const EXCEPTION = new Date('2027-03-20T05:30:00Z')

  it('reads Google’s time from the rule when the first start is where the rule resolves', () => {
    const moved = row({
      seriesId: 's1',
      timeZone: NY,
      startsAt: MOVED_START,
      startMinutes: 2 * HOUR_MIN + 30,
      importOffsetMin: HOUR_MIN,
      originalStartAt: EXCEPTION,
    })
    // Moved an hour on its own wall clock: 02:30 EDT.
    expect(foldSkipSlots([moved]).get('s1')).toEqual(new Set([Date.parse('2027-03-20T06:30:00Z')]))
  })

  it('reads a first start Google gave at the gap’s far side on its own wall clock', () => {
    // Google's instant is the start the mapper reads its time from (03:30 EDT),
    // so the rule, the sweep and the skipped slots agree on 03:30.
    const start = new Date('2027-03-14T07:30:00Z')
    const at = new Date('2027-03-20T07:30:00Z')
    const google = row({
      seriesId: 's1',
      timeZone: NY,
      startsAt: start,
      startMinutes: 3 * HOUR_MIN + 30,
      originalStartAt: at,
    })
    expect(foldSkipSlots([google]).get('s1')).toEqual(new Set([at.getTime()]))
  })
})

/** An ended copy's fixed rows: a timed one, two all-day ones, and one whose copy has no series. */
const SPANS = [
  { startAt: new Date('2027-01-18T05:00:00Z'), endAt: new Date('2027-01-20T04:59:00Z') },
  { startAt: new Date('2027-01-25T05:00:00Z'), endAt: new Date('2027-01-26T04:59:00Z') },
]
const ENDED_FIXED = [
  { seriesId: 's1', startAt: B, endAt: new Date('2027-01-13T13:00:00Z'), allDay: false },
  ...SPANS.map((span) => ({ seriesId: 's1', ...span, allDay: true })),
  { seriesId: null, ...SPANS[0]!, allDay: true },
]

/** No ended copy left a fixed row. */
const NO_ROWS = Promise.resolve([])

describe('importedFixedRows', () => {
  it('reads the fixed rows alone, sent once however many await it', async () => {
    mockReleasedRows.mockResolvedValueOnce(ENDED_FIXED)
    const rows = importedFixedRows('user-1')
    expect(await Promise.all([rows, rows])).toEqual([ENDED_FIXED, ENDED_FIXED])
    expect(mockReleasedRows).toHaveBeenCalledExactlyOnceWith('user-1', 'fixed')
  })
})

describe('importedAllDaySpans', () => {
  it('gathers the spans of an ended copy’s fixed all-day rows by the new series (#898)', async () => {
    const fixedRows = Promise.resolve(ENDED_FIXED)
    expect(await importedAllDaySpans(fixedRows)).toEqual(new Map([['s1', SPANS]]))
  })
})

describe('importedSkipSlots', () => {
  it('reads the master’s state and the child’s row, for a detached master (#482)', async () => {
    mockWhere.mockResolvedValueOnce([])
    await importedSkipSlots('user-1', NO_ROWS)
    const fields = vi.mocked(db.select).mock.calls[0]![0] as unknown as Record<string, unknown>
    expect(fields).toMatchObject({ masterState: googleEventLinks.state })
    expect(rendered(sql`${fields.childEventId}`)).toBe('"child"."event_id"')
  })

  it('reads each series’ first start, for the rule’s own time in Google’s frame (#756)', async () => {
    mockWhere.mockResolvedValueOnce([])
    await importedSkipSlots('user-1', NO_ROWS)
    expect(db.select).toHaveBeenCalledWith(
      expect.objectContaining({ startsAt: eventSeries.startsAt }),
    )
  })

  it('leaves out the RDATE link of a calendar deselected with its rows kept (#756)', async () => {
    // A deselect releases the link (`detached`, etag 'deselected'); its series and rows stay,
    // so the sweep still reads it, by its slot alone: never by its state or its etag.
    // Only an `instance` child's state is read (#898).
    mockWhere.mockResolvedValueOnce([
      row({
        seriesId: 's1',
        timeZone: 'America/New_York',
        startsAt: new Date('2026-10-24T13:00:00Z'),
        startMinutes: 9 * HOUR_MIN,
        originalStartAt: new Date('2026-12-03T20:00:00Z'),
      }),
    ])
    const slots = await importedSkipSlots('user-1', NO_ROWS)
    expect(slots.get('s1')).toEqual(new Set())
    const on = (mockLeftJoin.mock.calls[0] as unknown as [unknown, SQL])[1]
    expect(rendered(on)).toMatch(
      /and \("child"\."kind" in \(\$1, \$2\) or \("child"\."kind" = \$3 and "child"\."state" = \$4\)\)\)$/,
    )
    expect(rendered(on)).not.toMatch(/etag/)
  })

  it("reads the user's series masters joined to their series and children, once", async () => {
    mockWhere.mockResolvedValueOnce([row({ seriesId: 's1', exdates: [EX], originalStartAt: A })])
    const slots = await importedSkipSlots('user-1', NO_ROWS)
    expect(slots.get('s1')?.size).toBe(2)
    expect(mockWhere).toHaveBeenCalledTimes(1)
  })

  it('folds an ended copy’s kept override slots as the new series’ own, moved with it (#900)', async () => {
    // Google's 12:00 UTC, moved an hour later in Cybond since.
    mockWhere.mockResolvedValueOnce([
      row({
        seriesId: 's1',
        startsAt: new Date('2027-01-04T13:00:00Z'),
        startMinutes: 13 * HOUR_MIN,
        importOffsetMin: HOUR_MIN,
      }),
    ])
    mockReleasedOverrides.mockResolvedValueOnce([
      { seriesId: 's1', originalStartAt: A, childEventId: null },
      // Off the new series' rule time: no slot of its rule.
      { seriesId: 's1', originalStartAt: new Date('2027-01-13T15:00:00Z'), childEventId: 'e1' },
      // A series no master link read names, or none at all.
      { seriesId: 's2', originalStartAt: B, childEventId: null },
      { seriesId: null, originalStartAt: B, childEventId: null },
    ])
    expect(await importedSkipSlots('user-1', NO_ROWS)).toEqual(
      new Map([['s1', new Set([Date.parse('2027-01-11T13:00:00Z')])]]),
    )
  })

  it('adds where an ended copy’s timed fixed rows stand, never an all-day one (#900)', async () => {
    mockWhere.mockResolvedValueOnce([
      row({ seriesId: 's1', originalStartAt: A, importOffsetMin: HOUR_MIN }),
    ])
    const slots = await importedSkipSlots('user-1', Promise.resolve(ENDED_FIXED))
    // Handed in, never read here: the caller shares the one read.
    expect(mockReleasedRows).not.toHaveBeenCalled()
    // The offset moves Google's slot, never a row: it stands where it stands.
    expect(slots.get('s1')).toEqual(new Set([A.getTime() + HOUR_MIN * 60_000, B.getTime()]))
  })

  it("reads each series' zone, offset and rule time, for where the moved rule generates", async () => {
    mockWhere.mockResolvedValueOnce([])
    await importedSkipSlots('user-1', NO_ROWS)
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
    await importedSkipSlots('user-1', NO_ROWS)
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

describe('keptInstanceStarts', () => {
  it('folds the rows by their master’s series, skipping a row with no start or series', async () => {
    mockKeptWhere.mockResolvedValueOnce([
      { seriesId: 's1', startAt: A },
      { seriesId: 's1', startAt: B },
      { seriesId: 's2', startAt: A },
      { seriesId: 's2', startAt: null },
      { seriesId: null, startAt: B },
    ])

    const starts = await keptInstanceStarts('user-1')

    expect(starts).toEqual(
      new Map([
        ['s1', new Set([A.getTime(), B.getTime()])],
        ['s2', new Set([A.getTime()])],
      ]),
    )
  })

  it("reads the user's instance links of a series master, each joined on id AND user_id", async () => {
    await keptInstanceStarts('user-1')

    expect(mockFrom).toHaveBeenCalledWith(googleEventLinks)
    const master = rendered((mockInnerJoin.mock.calls[0] as unknown as [unknown, SQL])[1])
    expect(master).toBe(
      [
        '("master"."user_id" = "google_event_links"."user_id"',
        ' and "master"."calendar_id" = "google_event_links"."calendar_id"',
        ' and "master"."google_event_id" = "google_event_links"."recurring_event_id"',
        ' and "master"."kind" = $1)',
      ].join(''),
    )
    expect(mockKeptJoin).toHaveBeenCalledWith(events, expect.anything())
    const row = rendered((mockKeptJoin.mock.calls[0] as unknown as [unknown, SQL])[1])
    expect(row).toBe(
      [
        '("events"."id" = "google_event_links"."event_id"',
        ' and "events"."user_id" = "google_event_links"."user_id")',
      ].join(''),
    )
    const where = new PgDialect().sqlToQuery(mockKeptWhere.mock.calls[0]![0] as SQL)
    expect(where.sql).toBe(
      '("google_event_links"."user_id" = $1 and "google_event_links"."kind" = $2)',
    )
    expect(where.params).toEqual(['user-1', 'instance'])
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

describe('seriesNotLinked', () => {
  it('is NOT EXISTS a link whose series is the row of the statement it sits in', () => {
    mockLinkWhere.mockReturnValueOnce(sql.raw('(the link subquery)'))

    const condition = seriesNotLinked()

    expect(rendered(condition)).toBe('not exists (the link subquery)')
    expect(mockFrom).toHaveBeenLastCalledWith(googleEventLinks)
    expect(rendered(mockLinkWhere.mock.calls[0]![0] as SQL)).toBe(
      [
        '("google_event_links"."user_id" = "event_series"."user_id"',
        ' and "google_event_links"."series_id" = "event_series"."id")',
      ].join(''),
    )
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
    expect(mockFrom.mock.calls).toEqual([[events], [googleEventLinks], [googleEventLinks]])
    expect(mockLinkWhere).toHaveBeenCalledTimes(2)
  })

  it('adds where the series’ kept off-rule rows stand after `after`, of any status (#904)', async () => {
    const before = new Date(AFTER.getTime() - 1)
    mockLinkWhere.mockReturnValueOnce(sql.raw('(the link subquery)')).mockResolvedValueOnce([])
    mockKeptWhere.mockResolvedValueOnce([
      { seriesId: 'series-1', startAt: B },
      { seriesId: 'series-1', startAt: before },
      { seriesId: 'series-2', startAt: A },
    ])

    expect(await linkedStartsAfter('user-1', 'series-1', AFTER)).toEqual(new Set([B.getTime()]))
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
