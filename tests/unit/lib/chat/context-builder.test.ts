import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/auth', () => ({ auth: vi.fn().mockResolvedValue({ user: { id: 'user-1' } }) }))

vi.mock('@/server/queries/events', () => ({ getUserEvents: vi.fn() }))
vi.mock('@/server/queries/tokens', () => ({ getTokenBalance: vi.fn().mockResolvedValue(847) }))
vi.mock('@/server/queries/series', () => ({ getSeriesForUser: vi.fn() }))
vi.mock('@/lib/report-error', () => ({ reportMessage: vi.fn() }))

import { reportMessage } from '@/lib/report-error'
import { MAX_DETAIL_LINES, MAX_DETAIL_LINES_PER_EVENT } from '@/lib/chat/detail-summary'
import { getUserEvents } from '@/server/queries/events'
import { getTokenBalance } from '@/server/queries/tokens'
import { getSeriesForUser } from '@/server/queries/series'
import { buildContextBlock } from '@/lib/chat/context-builder'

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

describe('buildContextBlock (habits model)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getUserEvents).mockResolvedValue([] as never)
    vi.mocked(getTokenBalance).mockResolvedValue(847)
    vi.mocked(getSeriesForUser).mockResolvedValue([] as never)
  })

  it('marks fixed events with [fixed] on their own line only (cybond-specs#9)', async () => {
    vi.mocked(getUserEvents).mockResolvedValueOnce([
      event({ id: 'work', title: 'Work shift', fixed: true }),
      event({ id: 'flex', title: 'Dentist', fixed: false }),
    ] as never)
    const ctx = await buildContextBlock('UTC', NOW)
    const lines = ctx.split('\n')
    const work = lines.find((l) => l.includes('[work]'))
    const flex = lines.find((l) => l.includes('[flex]'))
    expect(work).toContain('[fixed]')
    expect(flex).toBeDefined()
    expect(flex).not.toContain('[fixed]')
  })

  it('includes date, timezone, and credit balance', async () => {
    const ctx = await buildContextBlock('America/New_York', NOW)
    expect(ctx).toContain('Timezone: America/New_York')
    expect(ctx).toContain('847')
    expect(ctx).toMatch(/Date: \d{4}-\d{2}-\d{2}/)
  })

  it('lists a tracked series habit with its pattern, weekly target and this-week fit', async () => {
    vi.mocked(getSeriesForUser).mockResolvedValueOnce([
      series({ id: 'run', tracked: true, weeklyTarget: 3 }),
    ] as never)
    vi.mocked(getUserEvents).mockResolvedValueOnce([
      event({ id: 'done-1', seriesId: 'run', status: 'completed', startAt: IN_WEEK }),
    ] as never)
    const ctx = await buildContextBlock('UTC', NOW)
    expect(ctx).toContain('[run] Morning Run — Mon · 7:00 · 30m · target 3/wk · this week 1/3')
  })

  it('never lists a tracked event with no series as a habit', async () => {
    vi.mocked(getUserEvents).mockResolvedValueOnce([
      event({
        id: 'kept',
        title: 'Kept run',
        tracked: true,
        weeklyTarget: 3,
        startAt: OUT_OF_WEEK,
      }),
    ] as never)
    const ctx = await buildContextBlock('UTC', NOW)
    const habits = ctx.split("This week's events")[0]!
    expect(habits).not.toContain('[kept]')
    expect(habits).toMatch(/Habits[^\n]*\n {2}\(none\)/)
  })

  it('renders a habit with no weekly target as a bare count', async () => {
    vi.mocked(getSeriesForUser).mockResolvedValueOnce([
      series({ id: 'read', title: 'Read', tracked: true, weeklyTarget: null }),
    ] as never)
    const ctx = await buildContextBlock('UTC', NOW)
    expect(ctx).toContain('[read] Read — Mon · 7:00 · 30m · no weekly target · this week 0')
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
    const ctx = await buildContextBlock('UTC', NOW)
    expect(ctx).toContain('[h-00]')
    expect(ctx).toContain('[h-19]')
    expect(ctx).not.toContain('[h-20]')
  })

  it('lists untracked series in the repeating block, never in the habits block', async () => {
    vi.mocked(getSeriesForUser).mockResolvedValueOnce([
      series({ id: 'club', title: 'Book club', weekdays: [2] }),
      series({ id: 'run', tracked: true, weeklyTarget: 2 }),
    ] as never)
    const ctx = await buildContextBlock('UTC', NOW)
    const [habits, repeating] = ctx.split('Repeating series')
    expect(habits).toContain('[run]')
    expect(habits).not.toContain('[club]')
    expect(repeating).toContain('[club] Book club — Tue · 7:00 · 30m')
    expect(repeating).not.toContain('[run]')
  })

  it('caps the standalone series block at 20 lines', async () => {
    const many = Array.from({ length: 25 }, (_, i) =>
      series({ id: `s-${i}`, title: `Series ${i}` }),
    )
    vi.mocked(getSeriesForUser).mockResolvedValueOnce(many as never)
    const ctx = await buildContextBlock('UTC', NOW)
    expect(ctx).toContain('[s-0]')
    expect(ctx).toContain('[s-19]')
    expect(ctx).not.toContain('[s-20]')
  })

  it('renders an all-day event without a wall-clock time', async () => {
    vi.mocked(getUserEvents).mockResolvedValueOnce([
      event({ id: 'ad', title: 'Conference', allDay: true, startAt: IN_WEEK }),
    ] as never)
    const ctx = await buildContextBlock('UTC', NOW)
    expect(ctx).toMatch(/Conference.*all day/)
  })

  it('lists this-week events and excludes events outside the week', async () => {
    vi.mocked(getUserEvents).mockResolvedValueOnce([
      event({ id: 'this', title: 'This week thing', startAt: IN_WEEK }),
      event({ id: 'later', title: 'Later thing', startAt: OUT_OF_WEEK }),
    ] as never)
    const ctx = await buildContextBlock('UTC', NOW)
    expect(ctx).toContain('This week thing')
    expect(ctx).not.toContain('Later thing')
  })

  it('marks a completed event as done and a pending event as pending', async () => {
    vi.mocked(getUserEvents).mockResolvedValueOnce([
      event({ id: 'a', title: 'Finished', status: 'completed' }),
      event({ id: 'b', title: 'Upcoming', status: 'pending' }),
    ] as never)
    const ctx = await buildContextBlock('UTC', NOW)
    expect(ctx).toMatch(/Finished.*done/)
    expect(ctx).toMatch(/Upcoming.*pending/)
  })

  it('shows (none) for all three blocks when there is no data', async () => {
    const ctx = await buildContextBlock('UTC', NOW)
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
      vi.mocked(getUserEvents).mockResolvedValueOnce([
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
      const ctx = await buildContextBlock('UTC', NOW)
      expect(ctx).toMatch(
        /\[dent\] Dentist[^\n]*\n {4}· Bring: 0 of 1 done\n {4}· Forms \(clinic\.example\.com\)/,
      )
      expect(ctx).not.toContain('t0k3n')
      expect(ctx).not.toContain('"kind"')
    })

    it('caps each event at the per-event limit and says how many were left out', async () => {
      const count = MAX_DETAIL_LINES_PER_EVENT + 2
      vi.mocked(getUserEvents).mockResolvedValueOnce([event({ details: notes(count) })] as never)
      const lines = blockLines(await buildContextBlock('UTC', NOW))
      expect(lines).toHaveLength(MAX_DETAIL_LINES_PER_EVENT + 1)
      expect(lines.at(-1)).toBe('    · +2 more')
    })

    it('caps the summaries across the whole block, then shows only "+N more"', async () => {
      const eventCount = Math.ceil(MAX_DETAIL_LINES / MAX_DETAIL_LINES_PER_EVENT) + 2
      vi.mocked(getUserEvents).mockResolvedValueOnce(
        Array.from({ length: eventCount }, (_, i) =>
          event({
            id: `e-${i}`,
            startAt: new Date(IN_WEEK.getTime() + i * 60_000),
            details: notes(MAX_DETAIL_LINES_PER_EVENT, `e${i}`),
          }),
        ) as never,
      )
      const lines = blockLines(await buildContextBlock('UTC', NOW))
      const summaries = lines.filter((line) => !/^ {4}· \+\d+ more$/.test(line))
      expect(summaries).toHaveLength(MAX_DETAIL_LINES)
      expect(lines.at(-1)).toBe(`    · +${MAX_DETAIL_LINES_PER_EVENT} more`)
    })

    it('leaves out an invalid stored list and reports it', async () => {
      vi.mocked(getUserEvents).mockResolvedValueOnce([
        event({ details: [{ id: 'x', kind: 'mystery' }] }),
      ] as never)
      const ctx = await buildContextBlock('UTC', NOW)
      expect(blockLines(ctx)).toEqual([])
      expect(ctx).toContain('[evt-1] Dentist')
      expect(reportMessage).toHaveBeenCalledTimes(1)
    })

    it('adds no lines for an event without blocks', async () => {
      vi.mocked(getUserEvents).mockResolvedValueOnce([event({ details: [] })] as never)
      expect(blockLines(await buildContextBlock('UTC', NOW))).toEqual([])
    })
  })

  it('uses an empty userId when unauthenticated and still renders the header', async () => {
    const { auth } = await import('@/auth')
    vi.mocked(auth).mockResolvedValueOnce(null as never)
    const ctx = await buildContextBlock('UTC', NOW)
    expect(ctx).toContain('--- Current Context ---')
    expect(getTokenBalance).toHaveBeenCalledWith('')
    expect(getSeriesForUser).toHaveBeenCalledWith('')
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
      vi.mocked(getUserEvents).mockResolvedValue([
        event({ id: 'done-1', seriesId: 'run', status: 'completed', startAt: SAT_EVENING_LA }),
      ] as never)
    })

    it("counts the habit and lists the event in the viewer's week", async () => {
      const ctx = await buildContextBlock(LA, SAT_NOON_LA)
      expect(ctx).toContain('this week 1/3')
      expect(ctx).toContain('[done-1] Dentist · 2026-01-03 17:00 — done')
    })

    it("leaves the same session out of a UTC viewer's week", async () => {
      const ctx = await buildContextBlock('UTC', SAT_NOON_LA)
      expect(ctx).toContain('this week 0/3')
      expect(ctx).not.toContain('[done-1]')
    })

    it("heads the block with the viewer's date and Sunday–Saturday week", async () => {
      // Saturday 2026-01-03 22:30 in LA; Sunday 2026-01-04 in UTC.
      const ctx = await buildContextBlock(LA, new Date('2026-01-04T06:30:00.000Z'))
      expect(ctx).toContain('Date: 2026-01-03')
      expect(ctx).toContain('Week: 2025-12-28 – 2026-01-03')
    })
  })
})
