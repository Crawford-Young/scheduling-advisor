import { describe, it, expect, vi, beforeEach } from 'vitest'

// "All in series" on a series with day variants (cybond-specs#46): the rule
// write carries the shifted variants, a plain move keeps each row its own
// length, a length change clears the variants' lengths, a weekday's own title
// stays on its rows, and a move to another day is refused. The drizzle-orm
// mock keeps each `sql` fragment's text and values, so a case can read the
// statement back. Postgres proof: tests/integration/series-variant-shift.pg.test.ts.

const mockSelectLimit = vi.hoisted(() => vi.fn())
const mockSelectWhere = vi.hoisted(() => vi.fn())
const mockSelectFrom = vi.hoisted(() => vi.fn())
const mockSelect = vi.hoisted(() => vi.fn())

const mockUpdateReturning = vi.hoisted(() => vi.fn())
const mockUpdateWhere = vi.hoisted(() => vi.fn())
const mockUpdateSet = vi.hoisted(() => vi.fn())
const mockUpdate = vi.hoisted(() => vi.fn())
// The one select in a batch is its commit point (`ruleWriteHeld`): it answers
// a row, as Postgres does while the series stands.
const mockBatch = vi.hoisted(() =>
  vi.fn((queries: readonly (PromiseLike<unknown> | { readonly limit?: unknown })[]) =>
    Promise.all(queries.map((query) => (query && 'limit' in query ? [{ held: 1 }] : query))),
  ),
)

vi.mock('@/lib/logger', () => ({ logger: { info: vi.fn(), error: vi.fn() } }))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/db', () => ({ db: { select: mockSelect, update: mockUpdate, batch: mockBatch } }))
vi.mock('@/server/google-import/links', () => ({ isImportedSeries: vi.fn(async () => false) }))
// A delete's own statement for the import: src/server/google-import/merge-links.test.ts.
vi.mock('@/server/google-import/merge-links', () => ({ listAgain: vi.fn() }))
vi.mock('@/db/schema', () => ({
  events: {
    id: 'events.id',
    userId: 'events.userId',
    seriesId: 'events.seriesId',
    seriesSlot: 'events.seriesSlot',
    status: 'events.status',
    startAt: 'events.startAt',
    endAt: 'events.endAt',
    fixed: 'events.fixed',
    title: 'events.title',
    description: 'events.description',
    details: 'events.details',
    remindMinutesBefore: 'events.remindMinutesBefore',
  },
  eventSeries: {
    id: 'eventSeries.id',
    userId: 'eventSeries.userId',
    fixed: 'eventSeries.fixed',
    startsAt: 'eventSeries.startsAt',
    generatedThrough: 'eventSeries.generatedThrough',
    importOffsetMin: 'eventSeries.importOffsetMin',
    details: 'eventSeries.details',
  },
}))
// Its own tests and the SQL suites hold what the two statements say. Here, where
// a save sends them, each stands for itself in the batch.
const TITLES_STOOD = vi.hoisted(() => ({ op: 'titlesStood' }))
const TITLES_TIGHTENED = vi.hoisted(() => ({ op: 'titlesTightened' }))
const mockTitleSharing = vi.hoisted(() =>
  vi.fn(() => ({ before: [TITLES_STOOD], after: [TITLES_TIGHTENED] })),
)
vi.mock('@/server/core/title-sharing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/core/title-sharing')>()),
  titleSharing: mockTitleSharing,
}))

vi.mock('drizzle-orm', () => ({
  getTableColumns: (table: object) => table,
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  or: vi.fn((...args: unknown[]) => ({ op: 'or', args })),
  eq: vi.fn((col: unknown, val: unknown) => ({ op: 'eq', col, val })),
  gt: vi.fn((col: unknown, val: unknown) => ({ op: 'gt', col, val })),
  notExists: vi.fn((query: unknown) => ({ op: 'notExists', query })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    strings: [...strings],
    values,
  })),
  ne: vi.fn((col: unknown, val: unknown) => ({ op: 'ne', col, val })),
}))

import { events, eventSeries } from '@/db/schema'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { SERIES_VARIANT_DAYS_ERROR, SERIES_VARIANT_SLOT_ERROR } from '@/lib/schemas/event-bulk'
import type { DayVariant } from '@/lib/schemas/series-variants'
import { updateSeriesOccurrencesFor } from '@/server/core/series-edit'
import { zoneClock } from '@/server/zone-clock'
import type { Column } from 'drizzle-orm'

const USER = 'user-46'
const EVENT_ID = '550e8400-e29b-41d4-a716-446655440046'
const SERIES_ID = '660e8400-e29b-41d4-a716-446655440046'
const MONDAY = 1
const WEDNESDAY = 3
/** The edited row: Wednesday 7 January 2026, 09:00–09:30 UTC. */
const EDITED_START = '2026-01-07T09:00:00.000Z'
const EDITED_END = '2026-01-07T09:30:00.000Z'

interface Fragment {
  readonly op: 'sql'
  readonly strings: readonly string[]
  readonly values: readonly unknown[]
}

function isFragment(value: unknown): value is Fragment {
  return typeof value === 'object' && value !== null && (value as Fragment).op === 'sql'
}

/** A fragment as one string: its text with each value written in its place. */
function render(value: unknown): string {
  if (!isFragment(value)) return String(value)
  return value.strings
    .map((text, i) => text + (i < value.values.length ? render(value.values[i]) : ''))
    .join('')
}

/** `column`'s wall clock in `zone`, as the statements read it. */
function clockOf(zone: string, column: unknown): string {
  return render(zoneClock(zone)(column as Column))
}

/** A row's weekday on the series' clock, as the fills read it. */
const WEEKDAY = `extract(dow from ${render(zoneClock('UTC')(events.startAt))})::int`

beforeEach(() => {
  vi.resetAllMocks()
  mockSelectWhere.mockReturnValue({ limit: mockSelectLimit })
  mockSelectFrom.mockReturnValue({ where: mockSelectWhere })
  mockSelect.mockReturnValue({ from: mockSelectFrom })
  mockUpdateSet.mockReturnValue({ where: mockUpdateWhere })
  mockUpdate.mockReturnValue({ set: mockUpdateSet })
  mockUpdateWhere.mockImplementation(() =>
    Object.assign(Promise.resolve(undefined), { returning: mockUpdateReturning }),
  )
})

/** Weekly Monday and Wednesday 09:00 UTC for 30 minutes, with `dayVariants`. */
function reads(
  dayVariants: readonly DayVariant[],
  rule: Readonly<Record<string, unknown>> = {},
  edited: Readonly<Record<string, unknown>> = {},
): void {
  mockSelectLimit
    .mockResolvedValueOnce([
      {
        seriesId: SERIES_ID,
        startAt: new Date(EDITED_START),
        endAt: new Date(EDITED_END),
        allDay: false,
        fixed: false,
        seriesSlot: 0,
        ...edited,
      },
    ])
    .mockResolvedValueOnce([
      {
        freq: 'weekly',
        weekdays: [MONDAY, WEDNESDAY],
        dayOfMonth: null,
        nthOrdinal: null,
        nthWeekday: null,
        month: null,
        startMinutes: 540,
        durationMin: 30,
        timeZone: 'UTC',
        until: null,
        dayVariants,
        slots: [],
        ...rule,
      },
    ])
    // The fixed probe: none.
    .mockResolvedValueOnce([])
  mockUpdateReturning.mockResolvedValue([{ id: EVENT_ID }])
}

function occurrenceSet(): Record<string, unknown> {
  return mockUpdateSet.mock.calls[0]![0] as Record<string, unknown>
}

function seriesSet(): Record<string, unknown> {
  return mockUpdateSet.mock.calls[1]![0] as Record<string, unknown>
}

describe('updateSeriesOccurrencesFor with day variants — a time change', () => {
  it('moves every variant start with the series on a plain move, keeping each length', async () => {
    reads([{ weekday: MONDAY, startMinutes: 600, durationMin: 45 }])

    const result = await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-01-07T10:00:00.000Z',
      endAt: '2026-01-07T10:30:00.000Z',
    })

    expect(result).toEqual({ data: { count: 1 } })
    expect(seriesSet()).toMatchObject({
      startMinutes: 600,
      durationMin: 30,
      dayVariants: [{ weekday: MONDAY, startMinutes: 660, durationMin: 45 }],
    })
    // Each row's end is its own length after its new start, measured on the wall clock.
    const end = render(occurrenceSet().endAt)
    expect(end).toContain(`extract(epoch from (${clockOf('UTC', events.endAt)} - GREATEST(`)
    // Each row is read at its own weekday's slot: Monday's variant start.
    expect(render(occurrenceSet().startAt)).toContain(
      `CASE extract(dow from ${clockOf('UTC', events.startAt)})::int WHEN 1::int THEN 600::int ELSE 540::int END`,
    )
    expect(render(seriesSet().startsAt)).toContain(
      `CASE extract(dow from ${clockOf('UTC', eventSeries.startsAt)})::int WHEN 1::int THEN 600::int`,
    )
    expect(render(seriesSet().generatedThrough)).toContain(
      `extract(dow from ${clockOf('UTC', eventSeries.generatedThrough)})::int WHEN 1::int`,
    )
  })

  it.each([
    ['without variants', [] as DayVariant[], '1800'],
    [
      "with a variant's own length",
      [{ weekday: MONDAY, durationMin: 45 }] as DayVariant[],
      `(CASE extract(dow from ${clockOf('UTC', events.startAt)})::int WHEN 1::int THEN 2700::int ELSE 1800::int END)`,
    ],
  ])(
    "keeps a row its weekday's rule length on a plain move when its end is generation's, %s",
    async (_name, dayVariants, ruleSeconds) => {
      reads(dayVariants)

      await updateSeriesOccurrencesFor(USER, {
        eventId: EVENT_ID,
        startAt: '2026-01-07T10:00:00.000Z',
        endAt: '2026-01-07T10:30:00.000Z',
      })

      // A row whose end is where generation ends its weekday's rule length
      // (a spring-forward gap stores a swallowed end at the gap's end, #853)
      // keeps that length, not its longer wall-clock span.
      const end = render(occurrenceSet().endAt)
      expect(end).toContain(`(CASE WHEN events.endAt = (SELECT CASE`)
      expect(end).toContain(`make_interval(secs => ${ruleSeconds})`)
      expect(end).toContain(`THEN ${ruleSeconds} WHEN extract(epoch from`)
    },
  )

  it.each([
    ['without variants', [] as DayVariant[]],
    ['with a variant', [{ weekday: MONDAY, startMinutes: 600 }] as DayVariant[]],
  ])(
    'keeps a row its exact own length on a plain move, seconds included, %s',
    async (_name, dayVariants) => {
      reads(dayVariants, {}, { endAt: new Date('2026-01-07T09:30:20.000Z') })

      await updateSeriesOccurrencesFor(USER, {
        eventId: EVENT_ID,
        startAt: '2026-01-07T10:00:00.000Z',
        endAt: '2026-01-07T10:30:20.000Z',
      })

      // Each row's end is its own stored length after its new start, never one
      // whole-minute length for all: a 30 min 20 s row stays 30 min 20 s.
      expect(render(occurrenceSet().endAt)).toContain(
        `extract(epoch from (${clockOf('UTC', events.endAt)} - GREATEST(`,
      )
    },
  )

  it('keeps the series length when one resized row is moved alone, without variants', async () => {
    // The rule says 30 minutes; this one row was resized to 45 and is moved a
    // plain hour: the other rows stay 30, so the rule must stay 30 too.
    reads([], {}, { endAt: new Date('2026-01-07T09:45:00.000Z') })

    await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-01-07T10:00:00.000Z',
      endAt: '2026-01-07T10:45:00.000Z',
    })

    expect(seriesSet()).toMatchObject({ startMinutes: 600, durationMin: 30 })
  })

  it('sets the new length on the series without variants when the length changes', async () => {
    reads([])

    await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-01-07T10:00:00.000Z',
      endAt: '2026-01-07T11:00:00.000Z',
    })

    expect(seriesSet()).toMatchObject({ startMinutes: 600, durationMin: 60 })
  })

  it('reads every row at the series slot when no variant has a start of its own', async () => {
    reads([{ weekday: MONDAY, title: 'Legs' }])

    await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-01-07T10:00:00.000Z',
      endAt: '2026-01-07T10:30:00.000Z',
    })

    expect(seriesSet()).toMatchObject({
      startMinutes: 600,
      durationMin: 30,
      dayVariants: [{ weekday: MONDAY, title: 'Legs' }],
    })
    expect(render(seriesSet().startsAt)).not.toContain('extract(dow')
  })

  it('sets one length on a length change and clears every variant length', async () => {
    reads([
      { weekday: MONDAY, startMinutes: 600, durationMin: 45 },
      { weekday: WEDNESDAY, durationMin: 20 },
    ])

    await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-01-07T10:00:00.000Z',
      endAt: '2026-01-07T11:00:00.000Z',
    })

    expect(seriesSet()).toMatchObject({
      startMinutes: 600,
      durationMin: 60,
      dayVariants: [{ weekday: MONDAY, startMinutes: 660 }],
    })
    expect(render(occurrenceSet().endAt)).not.toContain('extract(epoch from')
  })

  it('counts a row with no end as a length change', async () => {
    reads([{ weekday: MONDAY, durationMin: 45 }], {}, { endAt: null })

    await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-01-07T10:00:00.000Z',
      endAt: '2026-01-07T10:30:00.000Z',
    })

    expect(seriesSet()).toMatchObject({ durationMin: 30, dayVariants: [] })
  })

  it('refuses a move to another day, writing nothing', async () => {
    reads([{ weekday: MONDAY, startMinutes: 600 }])

    const result = await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-01-08T09:00:00.000Z',
      endAt: '2026-01-08T09:30:00.000Z',
    })

    expect(result).toEqual({ error: SERIES_VARIANT_DAYS_ERROR })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('refuses a daily series with variants moved to another day', async () => {
    reads([{ weekday: MONDAY, title: 'Legs' }], { freq: 'daily', weekdays: null })

    const result = await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-01-06T09:00:00.000Z',
      endAt: '2026-01-06T09:30:00.000Z',
    })

    expect(result).toEqual({ error: SERIES_VARIANT_DAYS_ERROR })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("refuses a move that takes another weekday's own start past midnight, writing nothing", async () => {
    reads([{ weekday: MONDAY, startMinutes: 1410 }])

    const result = await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-01-07T10:00:00.000Z',
      endAt: '2026-01-07T10:30:00.000Z',
    })

    // The edited Wednesday stays on its day: Monday's 23:30 would leave its own.
    expect(result).toEqual({ error: SERIES_VARIANT_SLOT_ERROR })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("refuses a move that takes the series' own start past midnight with the slot refusal", async () => {
    reads([{ weekday: WEDNESDAY, startMinutes: 540 }], { startMinutes: 1410 })

    const result = await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-01-07T10:00:00.000Z',
      endAt: '2026-01-07T10:30:00.000Z',
    })

    expect(result).toEqual({ error: SERIES_VARIANT_SLOT_ERROR })
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it("moves a typed gap slot from the edited row's own weekday start (#616)", async () => {
    // New York, Sunday 2026-03-08: Sunday's own 02:30 is skipped, so its row
    // stands at the gap's end, 03:00 EDT (07:00Z). 02:45 typed on it stands
    // there too. The shift runs from Sunday's 02:30, where generation put the
    // row: 15 minutes later, not 15 earlier from the row's own 03:00 (the
    // series' 09:00 does not resolve to that row).
    const SUNDAY = 0
    reads(
      [{ weekday: SUNDAY, startMinutes: 150 }],
      { timeZone: 'America/New_York', weekdays: [SUNDAY, WEDNESDAY] },
      {
        startAt: new Date('2026-03-08T07:00:00.000Z'),
        endAt: new Date('2026-03-08T07:30:00.000Z'),
      },
    )

    const result = await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-03-08T07:00:00.000Z',
      endAt: '2026-03-08T07:30:00.000Z',
      allDay: false,
      wallClockSlot: { startMinutes: 165, durationMin: 30 },
    })

    expect(result).toEqual({ data: { count: 1 } })
    expect(seriesSet()).toMatchObject({
      startMinutes: 555,
      durationMin: 30,
      dayVariants: [{ weekday: SUNDAY, startMinutes: 165 }],
    })
    expect(render(occurrenceSet().startAt)).toContain('make_interval(secs => 900)')
  })
})

describe('updateSeriesOccurrencesFor on a row whose end a spring-forward gap swallowed (#917)', () => {
  // New York skips 02:00-03:00 on Sunday 2026-03-08. The 01:30 30-minute
  // Sunday row ends at 02:00, skipped, so generation stores its end at the
  // gap's end: 01:30 EST (06:30Z) to 03:00 EDT (07:00Z), 90 wall-clock minutes.
  const SUNDAY = 0
  const newYork = { timeZone: 'America/New_York', weekdays: [SUNDAY, WEDNESDAY], startMinutes: 90 }
  const gapRow = {
    startAt: new Date('2026-03-08T06:30:00.000Z'),
    endAt: new Date('2026-03-08T07:00:00.000Z'),
  }
  const wednesdayLength = [{ weekday: WEDNESDAY, durationMin: 45 }] as DayVariant[]

  it.each([
    ['without variants', [] as DayVariant[], {}],
    ["with a Wednesday variant's own length", wednesdayLength, { dayVariants: wednesdayLength }],
  ])(
    'counts a drag that keeps its 30 real minutes as a plain move, %s',
    async (_name, dayVariants, variantPatch) => {
      reads(dayVariants, newYork, gapRow)

      // Dropped at 03:30 EDT, 30 real minutes kept: 03:30-04:00 EDT.
      const result = await updateSeriesOccurrencesFor(USER, {
        eventId: EVENT_ID,
        startAt: '2026-03-08T07:30:00.000Z',
        endAt: '2026-03-08T08:00:00.000Z',
      })

      // Its end is where generation ends the rule's 30 minutes from its start,
      // so its length is the rule's: unchanged, every row keeps its own, and
      // the rule and the variant keep theirs.
      expect(result).toEqual({ data: { count: 1 } })
      expect(seriesSet()).toMatchObject({ startMinutes: 210, durationMin: 30, ...variantPatch })
      expect(render(occurrenceSet().endAt)).toContain(
        `extract(epoch from (${clockOf('America/New_York', events.endAt)} - GREATEST(`,
      )
    },
  )

  it('counts 03:30-05:00 typed on it, the 90 minutes it shows, as a length change', async () => {
    reads(wednesdayLength, newYork, gapRow)

    const result = await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-03-08T07:30:00.000Z',
      endAt: '2026-03-08T09:00:00.000Z',
    })

    // 90 minutes is not the row's 30: every row and the rule take 90, and the
    // variant's own length goes, as on any length change.
    expect(result).toEqual({ data: { count: 1 } })
    expect(seriesSet()).toMatchObject({ startMinutes: 210, durationMin: 90, dayVariants: [] })
    expect(render(occurrenceSet().endAt)).not.toContain('extract(epoch from')
  })
})

describe('updateSeriesOccurrencesFor with day variants — fields', () => {
  it('drops the edited weekday’s own title, and reads each weekday at its own slot', async () => {
    reads([
      { weekday: MONDAY, title: 'Legs', startMinutes: 600 },
      { weekday: WEDNESDAY, title: 'Arms', startMinutes: 570 },
    ])

    await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      startAt: '2026-01-07T10:00:00.000Z',
      endAt: '2026-01-07T10:30:00.000Z',
      fields: { title: 'Training' },
    })

    const set = occurrenceSet()
    expect(render(set.title)).toBe(
      `CASE ${WEEKDAY} WHEN 1::int THEN events.title ELSE Training END`,
    )
    expect(render(set.startAt)).toContain(
      'WHEN 1::int THEN 600::int WHEN 3::int THEN 570::int ELSE 540::int END',
    )
    expect(seriesSet()).toMatchObject({
      title: 'Training',
      startMinutes: 600,
      dayVariants: [
        { weekday: MONDAY, title: 'Legs', startMinutes: 660 },
        { weekday: WEDNESDAY, startMinutes: 630 },
      ],
    })
  })

  it('names every weekday that keeps its own title when the edited one has none', async () => {
    const own = [
      { weekday: MONDAY, title: 'Legs' },
      { weekday: 5, title: 'Arms' },
    ]
    reads(own, { weekdays: [MONDAY, WEDNESDAY, 5] })

    await updateSeriesOccurrencesFor(USER, { eventId: EVENT_ID, fields: { title: 'Training' } })

    expect(render(occurrenceSet().title)).toBe(
      `CASE ${WEEKDAY} WHEN 1::int THEN events.title WHEN 5::int THEN events.title ELSE Training END`,
    )
    expect(seriesSet()).not.toHaveProperty('dayVariants')
  })

  it("keeps a weekday's own title and details on its rows; the series takes the new ones", async () => {
    reads([{ weekday: MONDAY, title: 'Legs', details: [] }])

    await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      fields: { title: 'Training', description: 'Warm up first', details: [] },
    })

    const set = occurrenceSet()
    expect(render(set.title)).toBe(
      `CASE ${WEEKDAY} WHEN 1::int THEN events.title ELSE Training END`,
    )
    // Neither list has a plan, so each row takes the new list around its own plan.
    const details = render(set.details)
    const kept = `CASE ${WEEKDAY} WHEN 1::int THEN events.details ELSE `
    expect(details.slice(0, kept.length)).toBe(kept)
    expect(details.slice(kept.length)).toMatch(
      /jsonb_path_query_first\(events\.details,[\s\S]* END$/,
    )
    // No variant names a description: every row takes it.
    expect(set.description).toBe('Warm up first')
    expect(seriesSet()).toMatchObject({
      title: 'Training',
      description: 'Warm up first',
    })
    expect(render(seriesSet().details)).toContain('jsonb_path_query_first(eventSeries.details,')
    expect(seriesSet()).not.toHaveProperty('dayVariants')
  })
})

// "All in series" sends the edited session's whole details list. When its
// exercise block is the one that session has stored, the person did not touch
// the plan: the series and each row keep their own block. What each row ends
// up holding is proven on Postgres:
// tests/integration/series-edit-keeps-plan.pg.test.ts.
describe('updateSeriesOccurrencesFor and the exercise plan', () => {
  const note = (text: string): DetailBlock => ({ id: 'n', kind: 'note', text, shared: false })
  const plan = (holdSec: number): DetailBlock => ({
    id: 'ex',
    kind: 'exercise',
    shared: false,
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
  const SERIES_DETAILS = [note('Bring water'), plan(40)]

  async function send(
    stored: readonly DetailBlock[],
    details: readonly DetailBlock[],
  ): Promise<void> {
    reads([], { details: SERIES_DETAILS }, { details: stored })
    const result = await updateSeriesOccurrencesFor(USER, {
      eventId: EVENT_ID,
      fields: { details },
    })
    expect(result).toEqual({ data: { count: 1 } })
  }

  it('writes the sent list as it is to no row when the plan is untouched', async () => {
    const sent = [note('Bring a towel'), plan(30)]

    await send([note('Bring water'), plan(30)], sent)

    expect(occurrenceSet()).toHaveProperty('details')
    expect(seriesSet()).toHaveProperty('details')
    expect(occurrenceSet().details).not.toEqual(sent)
    expect(seriesSet().details).not.toEqual(sent)
  })

  /** `plan(holdSec)` with its item marked as set by hand. */
  const markedPlan = (holdSec: number): DetailBlock => {
    const block = plan(holdSec)
    if (block.kind !== 'exercise') return block
    const routes = block.plan.routes.map((route) => ({
      ...route,
      items: route.items.map((item) => ({ ...item, edited: true as const })),
    }))
    return { ...block, plan: { routes } }
  }

  it.each([
    ['changed', [note('Bring water'), plan(30)], [note('Bring a towel'), plan(33)]],
    ['added', [note('Bring water')], [note('Bring a towel'), plan(33)]],
  ])('marks the item on the series alone when the plan was %s', async (_name, stored, sent) => {
    await send(stored, sent)

    expect(occurrenceSet().details).toStrictEqual(sent)
    expect(seriesSet().details).toStrictEqual([note('Bring a towel'), markedPlan(33)])
  })

  it('writes the sent list as it is when the plan was removed', async () => {
    const sent = [note('Bring a towel')]

    await send([note('Bring water'), plan(30)], sent)

    expect(occurrenceSet().details).toEqual(sent)
    expect(seriesSet().details).toEqual(sent)
  })

  it('compares with the plan the series holds, not with the edited session’s', async () => {
    await send([note('Bring water'), plan(30)], SERIES_DETAILS)

    expect(seriesSet().details).toStrictEqual(SERIES_DETAILS)
  })

  it('reads a plan that differs only in marks as untouched', async () => {
    const sent = [note('Bring a towel'), plan(30)]

    await send([note('Bring water'), markedPlan(30)], sent)

    expect(occurrenceSet().details).not.toEqual(sent)
    expect(seriesSet().details).not.toEqual(sent)
  })
})
