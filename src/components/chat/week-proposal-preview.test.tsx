import { render, screen } from '@testing-library/react'
import { axe } from 'jest-axe'
import { afterEach, describe, expect, it } from 'vitest'
import type { ProposalSlot } from '@/lib/chat/overlaps-fixed'
import type { DayEvent } from './day-proposal-preview'
import type { DayLookup } from './use-day-events'
import { WeekProposalPreview } from './week-proposal-preview'

// Seven days of a proposal among the person's own events. 2026-01-05 is a
// Monday. The strip draws 14 px to the hour, a block at least 6 px high.
const DATE = '2026-01-05'
const HOUR_PX = 14
const MIN_BLOCK_PX = 6
const FAILED_LINE = 'Your own events could not be loaded, so only the new sessions are shown.'
const RANGE_LABEL = 'First week, Mon 5 Jan to Sun 11 Jan'
const HOST_ZONE = process.env['TZ']

type State = 'ghost' | 'confirmed' | 'removed'

afterEach(() => {
  if (HOST_ZONE === undefined) delete process.env['TZ']
  else process.env['TZ'] = HOST_ZONE
})

function local(date: string, time: string): string {
  const [year, month, day] = date.split('-').map(Number)
  const [hour, minute] = time.split(':').map(Number)
  return new Date(year!, month! - 1, day!, hour!, minute!).toISOString()
}

/** A day of January 2026. */
const jan = (day: number): string => `2026-01-${String(day).padStart(2, '0')}`

function slot(date: string, start: string, end: string): ProposalSlot {
  return { date, start, end }
}

let nextId = 0

function between(title: string, start: string, end: string, extra?: Partial<DayEvent>): DayEvent {
  nextId += 1
  return { id: `e${nextId}`, title, start, end, fixed: false, allDay: false, ...extra }
}

function timed(
  title: string,
  date: string,
  from: string,
  to: string,
  extra?: Partial<DayEvent>,
): DayEvent {
  return between(title, local(date, from), local(date, to), extra)
}

/** An all-day event from `first` up to, not including, the midnight starting `after`. */
function allDay(title: string, first: string, after: string, fixed = false): DayEvent {
  return between(title, local(first, '00:00'), local(after, '00:00'), { allDay: true, fixed })
}

const ready = (...events: DayEvent[]): DayLookup => ({ status: 'ready', events })
const LOADING: DayLookup = { status: 'loading' }
const FAILED: DayLookup = { status: 'failed' }

/** Axis 08:00 to 13:00. */
const MORNING = [slot(DATE, '09:30', '12:00')]
const THREE = [
  slot(jan(5), '09:00', '11:00'),
  slot(jan(7), '09:00', '11:00'),
  slot(jan(9), '09:00', '11:00'),
]

interface DrawProps {
  readonly date?: string
  readonly sessions?: readonly ProposalSlot[]
  readonly lookup?: DayLookup
  readonly state?: State
}

function strip({
  date = DATE,
  sessions = MORNING,
  lookup = ready(),
  state = 'ghost',
}: DrawProps = {}) {
  return (
    <main>
      <WeekProposalPreview date={date} sessions={sessions} lookup={lookup} state={state} />
    </main>
  )
}

const draw = (props?: DrawProps) => render(strip(props))

const blocks = (): HTMLElement[] => screen.queryAllByTestId('week-block')
const solid = (): HTMLElement[] => blocks().filter((el) => el.dataset['variant'] === 'solid')
const added = (): HTMLElement[] => blocks().filter((el) => el.dataset['variant'] !== 'solid')
const daysOf = (elements: readonly HTMLElement[]): string[] =>
  elements.map((el) => el.dataset['day']!).sort()
const allDayDays = (): string[] => daysOf(screen.queryAllByTestId('week-all-day'))
const px = (el: HTMLElement): { top: string; height: string } => ({
  top: el.style.top,
  height: el.style.height,
})
const at = (top: number, height: number) => ({ top: `${top}px`, height: `${height}px` })
const label = (): string =>
  screen.getByTestId('week-proposal-preview').getAttribute('aria-label') ?? ''
const movableLine = (): string | null => screen.queryByText(/^Overlaps /)?.textContent ?? null
const overlapped = (): string[] => daysOf(added().filter((el) => el.dataset['overlap'] === 'true'))

describe('WeekProposalPreview: the time axis', () => {
  it('runs from an hour before the first session to an hour after the last, on whole hours', () => {
    draw()
    expect(px(added()[0]!)).toEqual(at(1.5 * HOUR_PX, 2.5 * HOUR_PX))
  })

  it('is shared by every day, from the earliest start to the latest end', () => {
    draw({ sessions: [slot(jan(5), '09:00', '09:30'), slot(jan(8), '14:00', '15:00')] })
    // 08:00 to 16:00 for both.
    expect(added().map(px)).toEqual([at(HOUR_PX, HOUR_PX / 2), at(6 * HOUR_PX, HOUR_PX)])
  })

  it('is never under four hours, and stops at midnight at the start of the day', () => {
    draw({
      sessions: [slot(DATE, '00:30', '01:00')],
      lookup: ready(timed('Late film', DATE, '03:00', '06:00')),
    })
    expect(px(added()[0]!)).toEqual(at(HOUR_PX / 2, HOUR_PX / 2))
    // 00:00 to 04:00, so the film shows its first hour.
    expect(px(solid()[0]!)).toEqual(at(3 * HOUR_PX, HOUR_PX))
  })

  it('is never under four hours, and stops at midnight at the end of the day', () => {
    draw({ sessions: [slot(DATE, '23:00', '23:30')] })
    // 20:00 to 24:00.
    expect(px(added()[0]!)).toEqual(at(3 * HOUR_PX, HOUR_PX / 2))
  })

  it('clips an event to the axis, and draws none that lies outside it', () => {
    draw({
      lookup: ready(
        timed('Early', jan(6), '06:00', '09:00'),
        timed('Late', jan(7), '12:00', '15:00'),
        timed('Before', jan(8), '05:00', '08:00'),
        timed('After', jan(9), '13:00', '14:00'),
      ),
    })
    expect(daysOf(solid())).toEqual([jan(6), jan(7)])
    expect(solid().map(px)).toEqual([at(0, HOUR_PX), at(4 * HOUR_PX, HOUR_PX)])
  })

  it('keeps a short event visible and inside the bottom', () => {
    draw({
      lookup: ready(
        timed('Call', jan(6), '10:00', '10:05'),
        timed('Last minute', jan(7), '12:55', '13:00'),
      ),
    })
    const [call, last] = solid()
    expect(px(call!)).toEqual(at(2 * HOUR_PX, MIN_BLOCK_PX))
    expect(last!.style.height).toBe(`${MIN_BLOCK_PX}px`)
    expect(parseFloat(last!.style.top) + MIN_BLOCK_PX).toBeLessThanOrEqual(5 * HOUR_PX)
  })

  it('labels every second hour on an axis of eight hours', () => {
    draw({ sessions: [slot(DATE, '09:00', '15:00')] })
    for (const hour of ['08:00', '10:00', '12:00', '14:00']) {
      expect(screen.getByText(hour)).toBeInTheDocument()
    }
    expect(screen.queryByText('09:00')).not.toBeInTheDocument()
  })

  it('labels every fourth hour on a taller axis', () => {
    draw({ sessions: [slot(DATE, '05:00', '15:00')] })
    for (const hour of ['04:00', '08:00', '12:00']) {
      expect(screen.getByText(hour)).toBeInTheDocument()
    }
    for (const hour of ['06:00', '10:00', '14:00']) {
      expect(screen.queryByText(hour)).not.toBeInTheDocument()
    }
  })
})

describe('WeekProposalPreview: days', () => {
  it('heads seven days from the given date, not from Sunday', () => {
    const { container } = draw({ date: jan(7), sessions: [slot(jan(7), '09:00', '10:00')] })
    expect(container.textContent).toMatch(
      /Wed\s*7.*Thu\s*8.*Fri\s*9.*Sat\s*10.*Sun\s*11.*Mon\s*12.*Tue\s*13/,
    )
  })

  it('draws each session on its own day', () => {
    draw({ sessions: THREE })
    expect(daysOf(added())).toEqual([jan(5), jan(7), jan(9)])
  })

  it('draws an event past midnight in both days it touches', () => {
    draw({
      // Axis 00:00 to 24:00.
      sessions: [slot(jan(8), '01:00', '02:00'), slot(jan(9), '22:00', '23:00')],
      lookup: ready(between('Night train', local(jan(5), '23:00'), local(jan(6), '01:00'))),
    })
    expect(daysOf(solid())).toEqual([jan(5), jan(6)])
    const on = (day: string) => px(solid().find((el) => el.dataset['day'] === day)!)
    expect(on(jan(5))).toEqual(at(23 * HOUR_PX, HOUR_PX))
    expect(on(jan(6))).toEqual(at(0, HOUR_PX))
  })

  it('does not give an event ending at midnight a block on the next day', () => {
    draw({
      sessions: [slot(jan(8), '01:00', '02:00'), slot(jan(9), '22:00', '23:00')],
      lookup: ready(between('Late shift', local(jan(5), '22:00'), local(jan(6), '00:00'))),
    })
    expect(daysOf(solid())).toEqual([jan(5)])
  })

  it('draws an event begun before the week on the first day only as far as it runs', () => {
    draw({
      lookup: ready(between('Overnight', local(jan(4), '22:00'), local(jan(5), '09:00'))),
    })
    expect(daysOf(solid())).toEqual([DATE])
    expect(px(solid()[0]!)).toEqual(at(0, HOUR_PX))
  })

  it('draws an event of no length where it starts, midnight included', () => {
    draw({
      // Axis 00:00 to 24:00.
      sessions: [slot(jan(8), '01:00', '02:00'), slot(jan(9), '22:00', '23:00')],
      lookup: ready(
        timed('Reminder', jan(6), '10:00', '10:00'),
        timed('New day', jan(7), '00:00', '00:00'),
      ),
    })
    expect(daysOf(solid())).toEqual([jan(6), jan(7)])
    expect(solid().map(px)).toEqual([at(10 * HOUR_PX, MIN_BLOCK_PX), at(0, MIN_BLOCK_PX)])
  })

  it('paints a short event over a longer one with the same start, in any order', () => {
    draw({
      lookup: ready(
        timed('Call', jan(6), '09:00', '09:30'),
        timed('Workshop', jan(6), '09:00', '12:00'),
      ),
    })
    expect(solid().map(px)).toEqual([at(HOUR_PX, 3 * HOUR_PX), at(HOUR_PX, HOUR_PX / 2)])
  })

  it('puts an all-day event ending at 23:59 on each of its days, and no further', () => {
    draw({
      lookup: ready(
        between('Trip', local(jan(6), '00:00'), local(jan(7), '23:59'), { allDay: true }),
      ),
    })
    expect(allDayDays()).toEqual([jan(6), jan(7)])
  })

  it('puts an all-day event in the row above, on every day of the week it touches', () => {
    draw({ lookup: ready(allDay('Trip', jan(4), jan(7))) })
    expect(allDayDays()).toEqual([jan(5), jan(6)])
    expect(solid()).toEqual([])
  })

  it.each([
    ['spring', '2026-03-06', '2026-03-08', '2026-03-09'],
    ['autumn', '2026-10-30', '2026-11-01', '2026-11-02'],
  ])('keeps days and hours right across the %s clock change', (_, date, change, after) => {
    process.env['TZ'] = 'America/New_York'
    draw({
      date,
      sessions: [slot(date, '09:30', '12:00'), slot(after, '09:30', '12:00')],
      lookup: ready(allDay('Fair', change, after), timed('Brunch', after, '10:00', '11:00')),
    })
    expect(allDayDays()).toEqual([change])
    expect(daysOf(added())).toEqual([date, after])
    expect(daysOf(solid())).toEqual([after])
    expect(px(solid()[0]!)).toEqual(at(2 * HOUR_PX, HOUR_PX))
  })
})

describe('WeekProposalPreview: states and lookup', () => {
  it.each(['ghost', 'confirmed'] as const)('draws the sessions as %s', (state) => {
    draw({ sessions: THREE, state, lookup: ready(timed('Lunch', jan(6), '09:00', '10:00')) })
    expect(added().map((el) => el.dataset['variant'])).toEqual([state, state, state])
    expect(solid()).toHaveLength(1)
  })

  it('draws no session once removed, and keeps the events', () => {
    draw({
      sessions: THREE,
      state: 'removed',
      lookup: ready(timed('Lunch', jan(6), '09:00', '10:00')),
    })
    expect(added()).toEqual([])
    expect(solid()).toHaveLength(1)
  })

  it('holds no text in a block, and no event title in the grid', () => {
    draw({ lookup: ready(timed('Lunch', jan(6), '09:00', '10:00'), allDay('Trip', DATE, jan(6))) })
    for (const block of blocks()) expect(block.textContent).toBe('')
    expect(screen.queryByText('Lunch')).not.toBeInTheDocument()
    expect(screen.queryByText('Trip')).not.toBeInTheDocument()
  })

  it('draws the sessions before the lookup lands, and does not move them when it does', () => {
    const { rerender } = draw({ lookup: LOADING })
    const before = added().map(px)
    expect(before).toEqual([at(1.5 * HOUR_PX, 2.5 * HOUR_PX)])
    expect(solid()).toEqual([])
    expect(screen.queryByText(FAILED_LINE)).not.toBeInTheDocument()

    rerender(
      strip({
        lookup: ready(timed('Whole day out', DATE, '05:00', '20:00'), allDay('Trip', DATE, jan(6))),
      }),
    )
    expect(added().map(px)).toEqual(before)
    expect(solid()).toHaveLength(1)
    expect(allDayDays()).toEqual([DATE])
  })

  it('says so when the events could not be loaded, and shows only the sessions', () => {
    draw({ lookup: FAILED })
    expect(screen.getByText(FAILED_LINE)).toBeVisible()
    expect(added()).toHaveLength(1)
    expect(solid()).toEqual([])
  })
})

describe('WeekProposalPreview: the spoken label', () => {
  it('is one image that says the week, the new sessions and the events, once each', () => {
    draw({
      sessions: THREE,
      lookup: ready(
        timed('Lunch', jan(6), '09:00', '10:00'),
        timed('Call', jan(8), '10:00', '11:00'),
        // Two days, one event.
        between('Overnight', local(jan(9), '23:00'), local(jan(10), '10:00')),
        allDay('Trip', jan(5), jan(8)),
        // Outside the axis and outside the week: not counted.
        timed('Dawn run', jan(6), '05:00', '06:00'),
        timed('Next month', '2026-02-02', '09:00', '10:00'),
      ),
    })
    expect(screen.getByRole('img')).toBe(screen.getByTestId('week-proposal-preview'))
    expect(label()).toBe(`${RANGE_LABEL}: 3 new sessions among 4 of your events.`)
  })

  it('uses the singular for one session', () => {
    draw({ lookup: ready(timed('Lunch', jan(6), '09:00', '10:00')) })
    expect(label()).toBe(`${RANGE_LABEL}: 1 new session among 1 of your events.`)
  })

  it.each([
    ['loading', LOADING],
    ['failed', FAILED],
  ])('leaves the events out while %s', (_, lookup) => {
    draw({ sessions: THREE, lookup })
    expect(label()).toBe(`${RANGE_LABEL}: 3 new sessions.`)
  })

  it('counts no sessions once removed', () => {
    draw({
      sessions: THREE,
      state: 'removed',
      lookup: ready(timed('Lunch', jan(6), '09:00', '10:00')),
    })
    expect(label()).toContain(RANGE_LABEL)
    expect(label()).toContain('1 of your events')
    expect(label()).not.toMatch(/[1-9]\d* new session/)
  })

  it.each([
    ['ghost', `${RANGE_LABEL}: 3 new sessions, and nothing else of yours.`],
    ['removed', `${RANGE_LABEL}: nothing of yours.`],
  ] as const)('says so when the week holds no event of theirs, while %s', (state, expected) => {
    draw({ sessions: THREE, state })
    expect(label()).toBe(expected)
  })

  it('says only the week once removed with no events to count', () => {
    draw({ sessions: THREE, state: 'removed', lookup: FAILED })
    expect(label()).toBe(`${RANGE_LABEL}.`)
  })

  it('names both months when the week crosses one', () => {
    draw({ date: '2026-01-28', sessions: [slot('2026-01-28', '09:00', '10:00')], lookup: LOADING })
    expect(label()).toBe('First week, Wed 28 Jan to Tue 3 Feb: 1 new session.')
  })
})

describe('WeekProposalPreview: what a session meets', () => {
  it('marks only the sessions that meet an event, fixed or not', () => {
    draw({
      sessions: THREE,
      lookup: ready(
        timed('Lunch', jan(5), '10:00', '12:00'),
        timed('Shift', jan(9), '08:00', '09:30', { fixed: true }),
      ),
    })
    expect(overlapped()).toEqual([jan(5), jan(9)])
  })

  it('does not mark a session an event only touches', () => {
    draw({
      lookup: ready(
        timed('Before', DATE, '08:00', '09:30'),
        timed('After', DATE, '12:00', '13:00'),
      ),
    })
    expect(overlapped()).toEqual([])
    expect(movableLine()).toBeNull()
  })

  it('counts an all-day event only when it is fixed', () => {
    draw({
      sessions: THREE,
      lookup: ready(allDay('Birthday', jan(5), jan(6)), allDay('Offsite', jan(7), jan(8), true)),
    })
    expect(overlapped()).toEqual([jan(7)])
    expect(movableLine()).toBeNull()
  })

  // The card's warning counts it too (`overlapsSlot`), so the two always agree.
  it('counts an event of no length inside a session', () => {
    draw({ lookup: ready(timed('Reminder', DATE, '10:00', '10:00')) })
    expect(overlapped()).toEqual([DATE])
    expect(movableLine()).toBe('Overlaps an event you can move: Reminder (Mon).')
  })

  it('counts an event running over from the evening before', () => {
    draw({
      sessions: [slot(jan(6), '00:30', '01:30')],
      lookup: ready(between('Night bus', local(jan(5), '23:00'), local(jan(6), '01:00'))),
    })
    expect(overlapped()).toEqual([jan(6)])
    expect(movableLine()).toBe('Overlaps an event you can move: Night bus (Tue).')
  })
})

describe('WeekProposalPreview: the line naming movable events', () => {
  const lunch = () => timed('Lunch', jan(7), '09:00', '10:00')

  it('names one event with its day, as plain wrapping text', () => {
    draw({ sessions: THREE, lookup: ready(lunch()) })
    expect(movableLine()).toBe('Overlaps an event you can move: Lunch (Wed).')
    const line = screen.getByText(/^Overlaps /)
    expect(line).toHaveClass('break-words')
    expect(line.closest('[aria-live], [role="status"], [role="alert"]')).toBeNull()
  })

  it('names each title once, with all its days', () => {
    draw({
      sessions: THREE,
      lookup: ready(
        lunch(),
        timed('Errands', jan(7), '10:00', '10:30'),
        timed('Errands', jan(7), '10:30', '11:00'),
        timed('Errands', jan(9), '10:00', '10:30'),
      ),
    })
    expect(movableLine()).toBe('Overlaps events you can move: Lunch (Wed), Errands (Wed, Fri).')
  })

  it('names three titles and counts the rest', () => {
    const titles = ['Alpha', 'Bravo', 'Charlie', 'Delta', 'Echo']
    draw({
      sessions: titles.map((_, index) => slot(jan(5 + index), '09:00', '10:00')),
      lookup: ready(
        ...titles.map((title, index) => timed(title, jan(5 + index), '09:00', '10:00')),
      ),
    })
    expect(movableLine()).toMatch(
      /^Overlaps events you can move: Alpha \(Mon\), Bravo \(Tue\), Charlie \(Wed\),? and 2 more\.$/,
    )
  })

  it('leaves fixed events to the card warning', () => {
    draw({
      sessions: THREE,
      lookup: ready(timed('Shift', jan(5), '09:00', '10:00', { fixed: true }), lunch()),
    })
    expect(movableLine()).toBe('Overlaps an event you can move: Lunch (Wed).')
  })

  it.each(['confirmed', 'removed'] as const)('is gone once %s', (state) => {
    draw({ sessions: THREE, lookup: ready(lunch()), state })
    expect(screen.getByTestId('week-proposal-preview')).toBeInTheDocument()
    expect(movableLine()).toBeNull()
  })

  it('shows a title as text, never as markup', () => {
    const title = '<img src=x alt=probe>'
    const { container } = draw({
      sessions: THREE,
      lookup: ready(timed(title, jan(7), '09:00', '10:00')),
    })
    expect(movableLine()).toBe(`Overlaps an event you can move: ${title} (Wed).`)
    expect(container.querySelector('img')).toBeNull()
  })
})

describe('WeekProposalPreview: accessibility', () => {
  const busy = ready(timed('Lunch', jan(7), '09:00', '10:00'), allDay('Trip', DATE, jan(6), true))

  it.each([
    ['open with overlaps', busy, 'ghost'],
    ['added', busy, 'confirmed'],
    ['declined', busy, 'removed'],
    ['loading', LOADING, 'ghost'],
    ['failed', FAILED, 'ghost'],
  ] as const)('has no axe violations while %s', async (_, lookup, state) => {
    draw({ sessions: THREE, lookup, state })
    expect(await axe(document.body)).toHaveNoViolations()
  })
})
