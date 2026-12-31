import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/server/queries/events', () => ({ getUserEventsFor: vi.fn() }))
vi.mock('@/server/queries/tokens', () => ({ getTokenBalance: vi.fn().mockResolvedValue(847) }))
vi.mock('@/server/queries/series', () => ({ getSeriesForUser: vi.fn() }))
vi.mock('@/server/google-import/links', () => ({ importedRowIds: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

import { reportMessage } from '@/lib/report-error'
import { MAX_DETAIL_LINES, MAX_DETAIL_LINES_PER_EVENT } from '@/lib/chat/detail-summary'
import { getUserEventsFor } from '@/server/queries/events'
import { getTokenBalance } from '@/server/queries/tokens'
import { getSeriesForUser } from '@/server/queries/series'
import { importedRowIds } from '@/server/google-import/links'
import { buildContextBlock } from '@/lib/chat/context-builder'
import { createTurnRefs, type TurnRefs } from '@/lib/chat/turn-refs'

// Local-constructed dates so the local-wall-clock week math in computeWeeklyFit
// resolves identically on any host timezone (CI runs UTC).
const NOW = new Date(2026, 5, 3, 12, 0) // Wed 2026-06-03 12:00 local
const IN_WEEK = new Date(2026, 5, 4, 9, 0) // Thu 2026-06-04 09:00 local
const OUT_OF_WEEK = new Date(2026, 5, 24, 9, 0) // three weeks later

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'evt-1',
    seriesId: null,
    tracked: false,
    weeklyTarget: null,
    title: 'Dentist',
    startAt: IN_WEEK,
    endAt: new Date(IN_WEEK.getTime() + 60 * 60 * 1000),
    allDay: false,
    status: 'pending',
    ...overrides,
  }
}

function series(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'series-1',
    tracked: false,
    weeklyTarget: null,
    title: 'Morning Run',
    freq: 'weekly',
    weekdays: [1],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 420,
    durationMin: 30,
    until: null,
    ...overrides,
  }
}

// One table per test, as the route builds one per request (cybond-specs#52).
let refs: TurnRefs = createTurnRefs()

function build(timezone: string, now: Date): Promise<string> {
  return buildContextBlock('user-1', timezone, refs, now)
}

/** Which of the person's rows carry a Google import link, as the reader answers. */
function imported(eventIds: readonly string[] = [], seriesIds: readonly string[] = []): void {
  vi.mocked(importedRowIds).mockResolvedValue({
    events: new Set(eventIds),
    series: new Set(seriesIds),
  })
}

describe('buildContextBlock (habits model)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    refs = createTurnRefs()
    vi.mocked(getUserEventsFor).mockResolvedValue([] as never)
    vi.mocked(getTokenBalance).mockResolvedValue(847)
    vi.mocked(getSeriesForUser).mockResolvedValue([] as never)
    vi.mocked(importedRowIds).mockReset()
    imported()
  })

  it('marks fixed events with [fixed] on their own line only (cybond-specs#9)', async () => {
    vi.mocked(getUserEventsFor).mockResolvedValueOnce([
      event({ id: 'work', title: 'Work shift', fixed: true }),
      event({ id: 'flex', title: 'Dentist', fixed: false }),
    ] as never)
    const ctx = await build('UTC', NOW)
    const lines = ctx.split('\n')
    const work = lines.find((l) => l.includes('[e1]'))
    const flex = lines.find((l) => l.includes('[e2]'))
    expect(work).toContain('[fixed]')
    expect(flex).toBeDefined()
    expect(flex).not.toContain('[fixed]')
  })

  // cybond-specs#52: the block names each event by a short ref, never its id.
  describe('short refs', () => {
    const EARLY_ID = '0b4e6f2a-1c3d-4e5f-8a9b-0c1d2e3f4a5b'
    const LATE_ID = '7d8e9f0a-1b2c-4d3e-8f4a-5b6c7d8e9f0a'
    const LATER_ID = 'c1d2e3f4-a5b6-4c7d-8e9f-0a1b2c3d4e5f'

    it('names the week events e1, e2… in line order and resolves them through the table', async () => {
      vi.mocked(getUserEventsFor).mockResolvedValueOnce([
        event({ id: LATE_ID, title: 'Late', startAt: new Date(IN_WEEK.getTime() + 3_600_000) }),
        event({ id: EARLY_ID, title: 'Early', startAt: IN_WEEK }),
      ] as never)
      const ctx = await build('UTC', NOW)
      expect(ctx).toMatch(/ {2}\[e1\] Early[^\n]*\n {2}\[e2\] Late/)
      expect(refs.events.idFor('e1')).toBe(EARLY_ID)
      expect(refs.events.idFor('e2')).toBe(LATE_ID)
      expect(ctx).not.toContain(EARLY_ID)
      expect(ctx).not.toContain(LATE_ID)
    })

    it('gives no ref to an event outside the week', async () => {
      vi.mocked(getUserEventsFor).mockResolvedValueOnce([
        event({ id: EARLY_ID, startAt: IN_WEEK }),
        event({ id: LATER_ID, startAt: OUT_OF_WEEK }),
      ] as never)
      await build('UTC', NOW)
      expect(refs.events.idFor('e1')).toBe(EARLY_ID)
      expect(refs.events.idFor('e2')).toBeUndefined()
    })

    it('names habits, then repeating series, by series refs that never resolve as events', async () => {
      vi.mocked(getSeriesForUser).mockResolvedValueOnce([
        series({ id: LATER_ID, title: 'Book club' }),
        series({ id: EARLY_ID, tracked: true, weeklyTarget: 2 }),
      ] as never)
      const ctx = await build('UTC', NOW)
      expect(ctx).toContain('[s1] Morning Run')
      expect(ctx).toContain('[s2] Book club')
      expect(refs.series.idFor('s1')).toBe(EARLY_ID)
      expect(refs.series.idFor('s2')).toBe(LATER_ID)
      expect(refs.events.idFor('s1')).toBeUndefined()
      expect(ctx).not.toContain(EARLY_ID)
    })
  })

  it('includes date, timezone, and credit balance', async () => {
    const ctx = await build('America/New_York', NOW)
    expect(ctx).toContain('Timezone: America/New_York')
    expect(ctx).toContain('847')
    expect(ctx).toMatch(/Date: \d{4}-\d{2}-\d{2}/)
  })

  it('lists a tracked series habit with its pattern, weekly target and this-week fit', async () => {
    vi.mocked(getSeriesForUser).mockResolvedValueOnce([
      series({ id: 'run', tracked: true, weeklyTarget: 3 }),
    ] as never)
    vi.mocked(getUserEventsFor).mockResolvedValueOnce([
      event({ id: 'done-1', seriesId: 'run', status: 'completed', startAt: IN_WEEK }),
    ] as never)
    const ctx = await build('UTC', NOW)
    expect(ctx).toContain('[s1] Morning Run — Mon · 7:00 · 30m · target 3/wk · this week 1/3')
  })

  it('never lists a tracked event with no series as a habit', async () => {
    vi.mocked(getUserEventsFor).mockResolvedValueOnce([
      event({
        id: 'kept',
        title: 'Kept run',
        tracked: true,
        weeklyTarget: 3,
        startAt: OUT_OF_WEEK,
      }),
    ] as never)
    const ctx = await build('UTC', NOW)
    const habits = ctx.split("This week's events")[0]!
    expect(habits).not.toContain('[e1]')
    expect(habits).toMatch(/Habits[^\n]*\n {2}\(none\)/)
  })

  it('renders a habit with no weekly target as a bare count', async () => {
    vi.mocked(getSeriesForUser).mockResolvedValueOnce([
      series({ id: 'read', title: 'Read', tracked: true, weeklyTarget: null }),
    ] as never)
    const ctx = await build('UTC', NOW)
    expect(ctx).toContain('[s1] Read — Mon · 7:00 · 30m · no weekly target · this week 0')
  })

  it('caps the habits block at 20 lines', async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      series({
        id: `h-${String(i).padStart(2, '0')}`,
        title: `Habit ${String(i).padStart(2, '0')}`,
        tracked: true,
        weeklyTarget: 1,
      }),
    )
    vi.mocked(getSeriesForUser).mockResolvedValueOnce(many as never)
    const ctx = await build('UTC', NOW)
    expect(ctx).toContain('[s1]')
    expect(ctx).toContain('[s20]')
    expect(ctx).not.toContain('[s21]')
  })

  it('lists untracked series in the repeating block, never in the habits block', async () => {
    vi.mocked(getSeriesForUser).mockResolvedValueOnce([
      series({ id: 'club', title: 'Book club', weekdays: [2] }),
      series({ id: 'run', tracked: true, weeklyTarget: 2 }),
    ] as never)
    const ctx = await build('UTC', NOW)
    const [habits, repeating] = ctx.split('Repeating series')
    expect(habits).toContain('[s1]')
    expect(habits).not.toContain('[s2]')
    expect(repeating).toContain('[s2] Book club — Tue · 7:00 · 30m')
    expect(repeating).not.toContain('[s1]')
  })

  it('names every time of a series and a habit with several a day, titles as data', async () => {
    const slots = [{ slot: 1, startMinutes: 1080, durationMin: 45, title: 'Late\nclub' }]
    vi.mocked(getSeriesForUser).mockResolvedValueOnce([
      series({ id: 'club', title: 'Book club', slots }),
      series({ id: 'run', tracked: true, slots }),
    ] as never)
    const ctx = await build('UTC', NOW)
    const times = 'Mon · 7:00 · 30m + 18:00 · 45m Late club'
    expect(ctx).toContain(`Morning Run — ${times} · `)
    expect(ctx).toContain(`Book club — ${times}`)
  })

  it('never lists a series merged into another in either block (cybond-specs#57)', async () => {
    vi.mocked(getSeriesForUser).mockResolvedValueOnce([
      series({ id: 'club', title: 'Book club', mergedIntoId: null }),
      series({ id: 'club-tue', title: 'Book club Tue', mergedIntoId: 'club' }),
      series({ id: 'gym', title: 'Gym', tracked: true, mergedIntoId: null }),
      series({ id: 'gym-mon', title: 'Gym Mon', tracked: true, mergedIntoId: 'gym' }),
    ] as never)
    const ctx = await build('UTC', NOW)
    expect(ctx).toContain('Book club')
    expect(ctx).toContain('Gym')
    expect(ctx).not.toContain('Book club Tue')
    expect(ctx).not.toContain('Gym Mon')
  })

  it('caps the standalone series block at 20 lines', async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      series({ id: `s-${i}`, title: `Series ${i}` }),
    )
    vi.mocked(getSeriesForUser).mockResolvedValueOnce(many as never)
    const ctx = await build('UTC', NOW)
    expect(ctx).toContain('[s1]')
    expect(ctx).toContain('[s20]')
    expect(ctx).not.toContain('[s21]')
  })

  it('renders an all-day event without a wall-clock time', async () => {
    vi.mocked(getUserEventsFor).mockResolvedValueOnce([
      event({ id: 'ad', title: 'Conference', allDay: true, startAt: IN_WEEK }),
    ] as never)
    const ctx = await build('UTC', NOW)
    expect(ctx).toMatch(/Conference.*all day/)
  })

  it('lists this-week events and excludes events outside the week', async () => {
    vi.mocked(getUserEventsFor).mockResolvedValueOnce([
      event({ id: 'this', title: 'This week thing', startAt: IN_WEEK }),
      event({ id: 'later', title: 'Later thing', startAt: OUT_OF_WEEK }),
    ] as never)
    const ctx = await build('UTC', NOW)
    expect(ctx).toContain('This week thing')
    expect(ctx).not.toContain('Later thing')
  })

  it('marks a completed event as done and a pending event as pending', async () => {
    vi.mocked(getUserEventsFor).mockResolvedValueOnce([
      event({ id: 'a', title: 'Finished', status: 'completed' }),
      event({ id: 'b', title: 'Upcoming', status: 'pending' }),
    ] as never)
    const ctx = await build('UTC', NOW)
    expect(ctx).toMatch(/Finished.*done/)
    expect(ctx).toMatch(/Upcoming.*pending/)
  })

  it('shows (none) for all three blocks when there is no data', async () => {
    const ctx = await build('UTC', NOW)
    expect(ctx).toContain('Habits')
    expect(ctx).not.toContain('Activities')
    expect(ctx).toContain("This week's events")
    expect(ctx).toContain('Repeating series')
    expect((ctx.match(/\(none\)/g) ?? []).length).toBe(3)
  })

  describe('detail block summaries', () => {
    function notes(count: number, prefix = 'note'): Record<string, unknown>[] {
      return Array.from({ length: count }, (_, i) => ({
        id: `${prefix}-${i}`,
        kind: 'note',
        text: `${prefix} ${i}`,
      }))
    }

    function blockLines(ctx: string): string[] {
      return ctx.split('\n').filter((line) => line.startsWith('    · '))
    }

    it('lists each block summary on its own line under the event, never the raw blocks', async () => {
      vi.mocked(getUserEventsFor).mockResolvedValueOnce([
        event({
          id: 'dent',
          details: [
            {
              id: 'c1',
              kind: 'checklist',
              label: 'Bring',
              items: [{ id: 'i', text: 'Card', done: false }],
            },
            { id: 'l1', kind: 'link', label: 'Forms', url: 'https://clinic.example.com/t0k3n' },
          ],
        }),
      ] as never)
      const ctx = await build('UTC', NOW)
      expect(ctx).toMatch(
        /\[e1\] Dentist[^\n]*\n {4}· Bring: 0 of 1 done\n {4}· Forms \(clinic\.example\.com\)/,
      )
      expect(ctx).not.toContain('t0k3n')
      expect(ctx).not.toContain('"kind"')
    })

    it('caps each event at the per-event limit and says how many were left out', async () => {
      const count = MAX_DETAIL_LINES_PER_EVENT + 2
      vi.mocked(getUserEventsFor).mockResolvedValueOnce([event({ details: notes(count) })] as never)
      const lines = blockLines(await build('UTC', NOW))
      expect(lines).toHaveLength(MAX_DETAIL_LINES_PER_EVENT + 1)
      expect(lines.at(-1)).toBe('    · +2 more')
    })

    it('caps the summaries across the whole block, then shows only "+N more"', async () => {
      const eventCount = Math.ceil(MAX_DETAIL_LINES / MAX_DETAIL_LINES_PER_EVENT) + 2
      vi.mocked(getUserEventsFor).mockResolvedValueOnce(
        Array.from({ length: eventCount }, (_, i) =>
          event({
            id: `e-${i}`,
            startAt: new Date(IN_WEEK.getTime() + i * 60_000),
            details: notes(MAX_DETAIL_LINES_PER_EVENT, `e${i}`),
          }),
        ) as never,
      )
      const lines = blockLines(await build('UTC', NOW))
      const summaries = lines.filter((line) => !/^ {4}· \+\d+ more$/.test(line))
      expect(summaries).toHaveLength(MAX_DETAIL_LINES)
      expect(lines.at(-1)).toBe(`    · +${MAX_DETAIL_LINES_PER_EVENT} more`)
    })

    it('leaves out an invalid stored list and reports it', async () => {
      vi.mocked(getUserEventsFor).mockResolvedValueOnce([
        event({ details: [{ id: 'x', kind: 'mystery' }] }),
      ] as never)
      const ctx = await build('UTC', NOW)
      expect(blockLines(ctx)).toEqual([])
      expect(ctx).toContain('[e1] Dentist')
      expect(reportMessage).toHaveBeenCalledTimes(1)
    })

    it('adds no lines for an event without blocks', async () => {
      vi.mocked(getUserEventsFor).mockResolvedValueOnce([event({ details: [] })] as never)
      expect(blockLines(await build('UTC', NOW))).toEqual([])
    })
  })

  // #85: the chat route passes the viewer's zone (tz cookie). Habit fit, the
  // event window and the week header all follow it, never the server's UTC.
  describe("the viewer's zone", () => {
    const LA = 'America/Los_Angeles'
    // Saturday 2026-01-03 12:00 in LA (20:00Z, a Saturday in UTC too).
    const SAT_NOON_LA = new Date('2026-01-03T20:00:00.000Z')
    // Saturday 2026-01-03 17:00 in LA; already Sunday 01:00 in UTC.
    const SAT_EVENING_LA = new Date('2026-01-04T01:00:00.000Z')

    beforeEach(() => {
      vi.mocked(getSeriesForUser).mockResolvedValue([
        series({ id: 'run', tracked: true, weeklyTarget: 3 }),
      ] as never)
      vi.mocked(getUserEventsFor).mockResolvedValue([
        event({ id: 'done-1', seriesId: 'run', status: 'completed', startAt: SAT_EVENING_LA }),
      ] as never)
    })

    it("counts the habit and lists the event in the viewer's week", async () => {
      const ctx = await build(LA, SAT_NOON_LA)
      expect(ctx).toContain('this week 1/3')
      expect(ctx).toContain('[e1] Dentist · 2026-01-03 17:00 — done')
    })

    it("leaves the same session out of a UTC viewer's week", async () => {
      const ctx = await build('UTC', SAT_NOON_LA)
      expect(ctx).toContain('this week 0/3')
      expect(ctx).not.toContain('[e1]')
    })

    it("heads the block with the viewer's date and Sunday–Saturday week", async () => {
      // Saturday 2026-01-03 22:30 in LA; Sunday 2026-01-04 in UTC.
      const ctx = await build(LA, new Date('2026-01-04T06:30:00.000Z'))
      expect(ctx).toContain('Date: 2026-01-03')
      expect(ctx).toContain('Week: 2025-12-28 – 2026-01-03')
    })
  })
})

// #429: rows imported from Google Calendar stay out of the context block, which
// goes with every message. Cy reads them through getWeekSchedule instead.
describe('buildContextBlock and Google imports', () => {
  const NOTE =
    'Some items imported from Google Calendar are not listed in this context. Before you plan or answer about any week, this week included, call getWeekSchedule to see them.'

  beforeEach(() => {
    vi.clearAllMocks()
    refs = createTurnRefs()
    vi.mocked(getUserEventsFor).mockResolvedValue([] as never)
    vi.mocked(getTokenBalance).mockResolvedValue(847)
    vi.mocked(getSeriesForUser).mockResolvedValue([] as never)
    vi.mocked(importedRowIds).mockReset()
    imported()
  })

  function rows(events: readonly object[], seriesRows: readonly object[] = []): void {
    vi.mocked(getUserEventsFor).mockResolvedValue(events as never)
    vi.mocked(getSeriesForUser).mockResolvedValue(seriesRows as never)
  }

  function noteCount(ctx: string): number {
    return ctx.split('\n').filter((line) => line.trim() === NOTE).length
  }

  const note = (text: string): object => ({ id: `n-${text}`, kind: 'note', text })

  it("asks which of the person's rows are imported", async () => {
    await build('UTC', NOW)
    // Once beside the rows and once after them.
    expect(vi.mocked(importedRowIds).mock.calls).toEqual([['user-1'], ['user-1']])
  })

  it('leaves out an imported event, its title, its detail lines and its ref', async () => {
    rows([
      event({
        id: 'from-google',
        title: 'Imported standup',
        details: [note('imported agenda')],
      }),
      event({
        id: 'mine',
        title: 'Dentist',
        startAt: new Date(IN_WEEK.getTime() + 60_000),
        details: [note('own reminder')],
      }),
    ])
    imported(['from-google'])
    const ctx = await build('UTC', NOW)
    expect(ctx).not.toContain('Imported standup')
    expect(ctx).not.toContain('imported agenda')
    expect(ctx).toContain('[e1] Dentist')
    expect(ctx).toContain('own reminder')
    expect(refs.events.idFor('e1')).toBe('mine')
    expect(refs.events.idFor('e2')).toBeUndefined()
    expect(noteCount(ctx)).toBe(1)
  })

  it('leaves out an imported repeating series and every occurrence of it', async () => {
    rows(
      [
        // No link of its own: imported because its series is.
        event({ id: 'occurrence', seriesId: 'g-series', title: 'Imported yoga' }),
        // An override has its own link.
        event({
          id: 'override',
          seriesId: 'g-series',
          title: 'Imported yoga moved',
          startAt: new Date(IN_WEEK.getTime() + 60_000),
        }),
        event({
          id: 'mine',
          seriesId: 'own-series',
          title: 'Book club',
          startAt: new Date(IN_WEEK.getTime() + 120_000),
        }),
      ],
      [
        series({ id: 'g-series', title: 'Imported yoga' }),
        series({ id: 'own-series', title: 'Book club' }),
      ],
    )
    imported(['override'], ['g-series'])
    const ctx = await build('UTC', NOW)
    expect(ctx).not.toContain('Imported yoga')
    expect(ctx).toContain('[e1] Book club')
    expect(ctx).toContain('[s1] Book club')
    expect(refs.events.idFor('e2')).toBeUndefined()
    expect(refs.series.idFor('s2')).toBeUndefined()
    expect(noteCount(ctx)).toBe(1)
  })

  // The person can switch tracking on for an imported series (#798), which
  // would put its Google title in the habits block.
  it('leaves a tracked imported series out of the habits block', async () => {
    rows(
      [],
      [
        series({ id: 'g-habit', title: 'Imported swim', tracked: true, weeklyTarget: 2 }),
        series({ id: 'own-habit', title: 'Morning Run', tracked: true, weeklyTarget: 3 }),
      ],
    )
    imported([], ['g-habit'])
    const ctx = await build('UTC', NOW)
    expect(ctx).not.toContain('Imported swim')
    expect(ctx).toContain('[s1] Morning Run')
    expect(refs.series.idFor('s1')).toBe('own-habit')
    expect(refs.series.idFor('s2')).toBeUndefined()
    expect(noteCount(ctx)).toBe(1)
  })

  it.each([
    ['repeating series', false],
    ['habits', true],
  ])('spends none of the %s line cap on imported series', async (_block, tracked) => {
    const fromGoogle = Array.from({ length: 20 }, (_, i) =>
      series({ id: `g-${i}`, title: `Imported ${String(i).padStart(2, '0')}`, tracked }),
    )
    // Sorts after every imported title, so the habits block would cut it first.
    rows([], [...fromGoogle, series({ id: 'own', title: 'Zumba', tracked })])
    imported(
      [],
      fromGoogle.map((row) => row.id as string),
    )
    const ctx = await build('UTC', NOW)
    expect(ctx).toContain('[s1] Zumba')
    expect(ctx).not.toContain('Imported 00')
  })

  it('spends none of the detail line budget on imported events', async () => {
    const blocks = (prefix: string): object[] =>
      Array.from({ length: MAX_DETAIL_LINES_PER_EVENT }, (_, i) => note(`${prefix} ${i}`))
    const fromGoogle = Array.from(
      { length: Math.ceil(MAX_DETAIL_LINES / MAX_DETAIL_LINES_PER_EVENT) },
      (_, i) =>
        event({
          id: `g-${i}`,
          title: `Imported ${i}`,
          startAt: new Date(IN_WEEK.getTime() + i * 60_000),
          details: blocks(`imported-${i}`),
        }),
    )
    rows([
      ...fromGoogle,
      event({
        id: 'mine',
        startAt: new Date(IN_WEEK.getTime() + 3_600_000),
        details: blocks('own'),
      }),
    ])
    imported(fromGoogle.map((row) => row.id as string))
    const ctx = await build('UTC', NOW)
    const detailLines = ctx.split('\n').filter((line) => line.startsWith('    · '))
    expect(detailLines).toHaveLength(MAX_DETAIL_LINES_PER_EVENT)
    expect(detailLines.every((line) => line.includes('own '))).toBe(true)
  })

  it('adds only the one fixed line to the block the own rows alone would give', async () => {
    const mine = event({ id: 'mine' })
    rows([mine])
    const alone = await build('UTC', NOW)

    refs = createTurnRefs()
    rows(
      [mine, event({ id: 'from-google', title: 'Imported standup' })],
      [
        series({ id: 'g-series', title: 'Imported yoga' }),
        series({ id: 'g-habit', title: 'Imported swim', tracked: true }),
      ],
    )
    imported(['from-google'], ['g-series', 'g-habit'])
    const ctx = await build('UTC', NOW)

    expect(noteCount(ctx)).toBe(1)
    expect(ctx.split('\n').filter((line) => line.trim() !== NOTE)).toEqual(alone.split('\n'))
    expect(ctx.endsWith('--- End Context ---')).toBe(true)
  })

  it('says so when every row is imported and each block reads (none)', async () => {
    rows([event({ id: 'from-google', title: 'Imported standup' })])
    imported(['from-google'])
    const ctx = await build('UTC', NOW)
    expect((ctx.match(/\(none\)/g) ?? []).length).toBe(3)
    expect(noteCount(ctx)).toBe(1)
  })

  it('adds no line when no row of this turn was left out', async () => {
    rows(
      [
        event({ id: 'mine' }),
        // Imported, but outside the week: the block would not have listed it.
        event({ id: 'from-google', title: 'Imported later', startAt: OUT_OF_WEEK }),
      ],
      [series({ id: 'own-series', title: 'Book club' })],
    )
    imported(['from-google', 'gone-event'], ['gone-series'])
    const ctx = await build('UTC', NOW)
    expect(ctx).toContain('[e1] Dentist')
    expect(ctx).toContain('[s1] Book club')
    expect(ctx).not.toContain('Google Calendar')
  })

  // The line says a row the block would have listed is missing, so a linked
  // series that would not have been listed adds nothing.
  it.each([
    ['repeating series', false],
    ['habits', true],
  ])('adds no line for an imported series past the %s line cap', async (_block, tracked) => {
    const own = Array.from({ length: 20 }, (_, i) =>
      series({ id: `own-${i}`, title: `Own ${String(i).padStart(2, '0')}`, tracked }),
    )
    // Sorts last, and stands last: twenty own lines fill the block before it.
    rows([], [...own, series({ id: 'g-series', title: 'Zumba from Google', tracked })])
    imported([], ['g-series'])
    const ctx = await build('UTC', NOW)
    expect(ctx).toContain('[s20] Own 19')
    expect(ctx).not.toContain('Zumba from Google')
    expect(ctx).not.toContain('Google Calendar')
  })

  it.each([
    ['repeating series', false],
    ['habits', true],
  ])('adds the line for an imported series the %s block would list', async (_block, tracked) => {
    const own = Array.from({ length: 19 }, (_, i) =>
      series({ id: `own-${i}`, title: `Own ${String(i).padStart(2, '0')}`, tracked }),
    )
    // The twentieth of twenty: the last one the cap lets in.
    rows([], [...own, series({ id: 'g-series', title: 'Zumba from Google', tracked })])
    imported([], ['g-series'])
    const ctx = await build('UTC', NOW)
    expect(ctx).not.toContain('Zumba from Google')
    expect(noteCount(ctx)).toBe(1)
  })

  // A merged series is never listed (cybond-specs#57), so leaving one out is no
  // line missing, and it takes no place under the cap from an imported one.
  it.each([
    ['repeating series', false],
    ['habits', true],
  ])('counts no merged series toward the %s left out', async (_block, tracked) => {
    const own = Array.from({ length: 19 }, (_, i) =>
      series({ id: `own-${i}`, title: `Own ${String(i).padStart(2, '0')}`, tracked }),
    )
    const merged = series({ id: 'merged', title: 'Own merged', mergedIntoId: 'own-0', tracked })
    rows([], [...own, merged])
    imported([], ['merged'])
    expect(noteCount(await build('UTC', NOW))).toBe(0)

    rows([], [...own, merged, series({ id: 'g-series', title: 'Zumba from Google', tracked })])
    imported([], ['g-series'])
    const ctx = await build('UTC', NOW)
    expect(ctx).not.toContain('Own merged')
    expect(ctx).not.toContain('Zumba from Google')
    expect(noteCount(ctx)).toBe(1)
  })

  // The block lists ended series too, so one left out is a line missing.
  it('adds the line for an ended imported series', async () => {
    rows([], [series({ id: 'g-series', title: 'Imported yoga', until: new Date(2026, 4, 1) })])
    imported([], ['g-series'])
    const ctx = await build('UTC', NOW)
    expect(ctx).not.toContain('Imported yoga')
    expect(noteCount(ctx)).toBe(1)
  })

  it('adds the line for an imported event of this week alone', async () => {
    rows([event({ id: 'from-google', title: 'Imported standup' })], [series({ id: 'own-series' })])
    imported(['from-google'])
    expect(noteCount(await build('UTC', NOW))).toBe(1)
  })

  describe('while a sync writes', () => {
    type RowIds = Awaited<ReturnType<typeof importedRowIds>>
    const NONE: RowIds = { events: new Set(), series: new Set() }
    const LINKED: RowIds = { events: new Set(['from-google']), series: new Set(['g-series']) }

    const EVENTS = [
      event({ id: 'from-google', title: 'Imported standup' }),
      event({ id: 'occurrence', seriesId: 'g-series', title: 'Imported yoga' }),
      event({ id: 'mine' }),
    ]
    const SERIES = [series({ id: 'g-series', title: 'Imported yoga' })]

    async function expectFiltered(): Promise<void> {
      const ctx = await build('UTC', NOW)
      expect(ctx).not.toContain('Imported')
      expect(ctx).toContain('[e1] Dentist')
      expect(noteCount(ctx)).toBe(1)
    }

    // An Undo between the two would hide a merged series from both reads otherwise.
    it('reads no row before the first link read is done', async () => {
      rows(EVENTS, SERIES)
      let finish!: (ids: RowIds) => void
      vi.mocked(importedRowIds)
        .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
        .mockResolvedValueOnce(NONE)
      vi.mocked(getUserEventsFor).mockClear()
      const built = expectFiltered()
      await Promise.resolve()
      expect(getUserEventsFor).not.toHaveBeenCalled()
      finish(LINKED)
      await built
    })

    // The link was deleted while the rows were read: the later read misses it.
    it('leaves out rows whose link only the first read finds', async () => {
      rows(EVENTS, SERIES)
      vi.mocked(importedRowIds).mockResolvedValueOnce(LINKED).mockResolvedValueOnce(NONE)
      await expectFiltered()
    })

    // The link was written while the rows were read: the first read misses it.
    it('leaves out rows whose link only the second read finds', async () => {
      rows(EVENTS, SERIES)
      vi.mocked(importedRowIds).mockResolvedValueOnce(NONE).mockResolvedValueOnce(LINKED)
      await expectFiltered()
    })

    // A row and its link are written in one batch, so the later link read must
    // wait for every row read, whichever of the two is the slow one.
    it.each(['events', 'series'])('finds a link written before slow %s answer', async (slow) => {
      let synced = false
      const answer = async (which: string, found: readonly object[]): Promise<never> => {
        if (which === slow) {
          await new Promise((resolve) => setTimeout(resolve, 0))
          synced = true
        }
        return found as never
      }
      vi.mocked(getUserEventsFor).mockImplementation(() => answer('events', EVENTS))
      vi.mocked(getSeriesForUser).mockImplementation(() => answer('series', SERIES))
      vi.mocked(importedRowIds).mockImplementation(async () => (synced ? LINKED : NONE))
      await expectFiltered()
    })
  })

  it.each(['first', 'second'])(
    'fails the block when the %s link read fails, rather than sending unfiltered rows',
    async (which) => {
      rows([event({ id: 'from-google', title: 'Imported standup' })])
      const read = vi.mocked(importedRowIds)
      if (which === 'second') read.mockResolvedValueOnce({ events: new Set(), series: new Set() })
      read.mockRejectedValueOnce(new Error('link read failed'))
      await expect(build('UTC', NOW)).rejects.toThrow('link read failed')
    },
  )
})
