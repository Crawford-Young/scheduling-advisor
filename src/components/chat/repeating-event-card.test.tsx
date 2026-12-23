import { render, screen, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DayEvent } from './day-proposal-preview'

// Cy's event proposal drawn through the renderer the chat uses, with the real
// card and previews: a proposal with two or more days in its first week is
// checked and shown over the week, any other over its one day.

const {
  getEventsForDayMock,
  getEventsForWeekMock,
  createSeriesMock,
  createEventMock,
  noticeSignedOutMock,
} = vi.hoisted(() => ({
  getEventsForDayMock: vi.fn(),
  getEventsForWeekMock: vi.fn(),
  createSeriesMock: vi.fn(),
  createEventMock: vi.fn(),
  noticeSignedOutMock: vi.fn<(error: unknown) => boolean>(),
}))
// Not drawn here, and its actions would pull in the server environment.
vi.mock('@/components/cards/schedule-suggestion', () => ({ ScheduleSuggestion: () => null }))
vi.mock('@/server/actions/day-events', () => ({
  getEventsForDay: getEventsForDayMock,
  getEventsForWeek: getEventsForWeekMock,
}))
vi.mock('@/server/actions/series', () => ({ createSeries: createSeriesMock }))
vi.mock('@/server/actions/events', () => ({ createEvent: createEventMock }))
vi.mock('@/server/actions/chat-action', () => ({ confirmProposedAction: vi.fn() }))
vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/lib/signed-out-notice', () => ({ noticeSignedOut: noticeSignedOutMock }))

import { localDayRange, localWeekRange } from '@/lib/chat/day-range'
import { addLocalDays, formatLocalDate, parseLocalDate } from '@/lib/chat/proposal-until'
import { createSeriesSchema } from '@/lib/schemas/series'
import { generateSeriesSeeds, type GenerationSeries } from '@/lib/series-generation'
import { ToolResultRenderer } from './tool-result-renderer'

const TITLE = 'Morning stretch'
/** 2026-01-05 is a Monday. */
const DATE = '2026-01-05'
const SLOT = { title: TITLE, date: DATE, start: '07:00', end: '07:30' }
const DAILY = { ...SLOT, recurrence: 'daily' }
const MON_FRI = {
  ...SLOT,
  recurrence: 'weekly',
  recurrenceDays: ['Mon', 'Fri'],
  recurrenceCount: 8,
}
/** Neither is the first day's own weekday. */
const TUE_THU = { ...SLOT, recurrence: 'weekly', recurrenceDays: ['Tue', 'Thu'] }

const CONFIRM = { name: `Confirm: ${TITLE}` }
const DENY = { name: `Deny: ${TITLE}` }
const STRIP = 'week-proposal-preview'
const DAY_COLUMN = 'day-proposal-preview'
const CHECKING_WEEK = 'Checking your week…'
const CHECKING_DAY = 'Checking your day…'

const jan = (day: number): string => `2026-01-${String(day).padStart(2, '0')}`

/** An event on a local day of January 2026, at local hours. */
function eventOn(title: string, day: number, from: number, to: number, fixed = true): DayEvent {
  return {
    id: `${title}-${day}`,
    title,
    start: new Date(2026, 0, day, from).toISOString(),
    end: new Date(2026, 0, day, to).toISOString(),
    fixed,
    allDay: false,
  }
}

interface DrawOptions {
  readonly popup?: boolean
}

function draw(result: unknown, { popup = true }: DrawOptions = {}) {
  const append = vi.fn()
  const onEventResolved = vi.fn()
  const card = (output: unknown) => (
    <main>
      <ToolResultRenderer
        toolInvocation={{ toolCallId: 'tc1', toolName: 'proposeEvent', result: output }}
        append={append}
        onEventResolved={onEventResolved}
        inlineDayPreview={popup}
      />
    </main>
  )
  const view = render(card(result))
  // A new object with the same proposal, as a re-rendered message hands in.
  const redraw = (): void => view.rerender(card(structuredClone(result)))
  return { ...view, append, onEventResolved, redraw }
}

const blocks = (): HTMLElement[] => screen.queryAllByTestId('week-block')
const sessions = (): HTMLElement[] => blocks().filter((el) => el.dataset['variant'] !== 'solid')
const variants = (): string[] => sessions().map((el) => el.dataset['variant']!)
const sessionDays = (): string[] => sessions().map((el) => el.dataset['day']!)
const warning = (): string => screen.getByTestId('fixed-warning').textContent ?? ''

/** Waits until the card's lookup has answered: ✓ or "Add anyway" is offered. */
async function answered(): Promise<HTMLElement> {
  return screen.findByRole('button', { name: new RegExp(`^(Confirm: ${TITLE}|Add anyway)$`) })
}

async function confirm(user: UserEvent = userEvent.setup()): Promise<void> {
  await user.click(await screen.findByRole('button', CONFIRM))
  await screen.findByText('Added')
}

async function deny(user: UserEvent = userEvent.setup()): Promise<void> {
  await user.click(screen.getByRole('button', DENY))
  await user.click(screen.getByRole('button', { name: /send/i }))
}

beforeEach(() => {
  getEventsForDayMock.mockReset().mockResolvedValue([])
  getEventsForWeekMock.mockReset().mockResolvedValue([])
  createSeriesMock.mockReset().mockResolvedValue({ data: { id: 's1', title: TITLE } })
  createEventMock.mockReset().mockResolvedValue({ data: { id: 'e1', title: TITLE } })
  noticeSignedOutMock.mockReset().mockReturnValue(false)
})

describe('repeating event card: the one lookup', () => {
  it.each([
    ['daily', DAILY],
    ['weekly on two weekdays', MON_FRI],
    ['weekly without the first day’s own weekday', TUE_THU],
  ])('reads the seven days from the first one, once, for %s', async (_, proposal) => {
    const { redraw } = draw(proposal)
    await answered()
    expect(getEventsForWeekMock).toHaveBeenCalledExactlyOnceWith(localWeekRange(DATE))
    expect(getEventsForDayMock).not.toHaveBeenCalled()
    redraw()
    expect(getEventsForDayMock.mock.calls.length + getEventsForWeekMock.mock.calls.length).toBe(1)
  })

  it('reads the week on /chat too, where no preview is drawn', async () => {
    draw(MON_FRI, { popup: false })
    await answered()
    expect(getEventsForWeekMock).toHaveBeenCalledExactlyOnceWith(localWeekRange(DATE))
    expect(getEventsForDayMock).not.toHaveBeenCalled()
    expect(screen.queryByTestId(STRIP)).not.toBeInTheDocument()
    expect(screen.queryByTestId(DAY_COLUMN)).not.toBeInTheDocument()
  })

  it.each([
    ['a one-off', SLOT, null],
    ['a monthly', { ...SLOT, recurrence: 'monthly' }, 'Repeats monthly'],
    [
      'a weekly on one day',
      { ...SLOT, recurrence: 'weekly', recurrenceDays: ['Mon'], recurrenceCount: 8 },
      'Repeats weekly · Mon · 8 weeks',
    ],
    ['a weekly with no days', { ...SLOT, recurrence: 'weekly' }, 'Repeats weekly'],
    [
      'a weekly with an empty day list',
      { ...SLOT, recurrence: 'weekly', recurrenceDays: [] },
      'Repeats weekly',
    ],
    ['a daily of one day', { ...DAILY, recurrenceCount: 1 }, 'Repeats daily · 1 day'],
  ])('keeps the day lookup and day column for %s proposal', async (_, proposal, summary) => {
    draw(proposal)
    expect(screen.getByRole('status')).toHaveTextContent(CHECKING_DAY)
    const column = await screen.findByTestId(DAY_COLUMN)
    expect(getEventsForDayMock).toHaveBeenCalledExactlyOnceWith(localDayRange(DATE))
    expect(getEventsForWeekMock).not.toHaveBeenCalled()
    expect(screen.queryByTestId(STRIP)).not.toBeInTheDocument()
    expect(within(column).getByTestId('day-block')).toHaveAttribute('data-variant', 'ghost')
    if (summary === null) expect(screen.queryByText(/^Repeats /)).not.toBeInTheDocument()
    else expect(screen.getByText(summary)).toBeInTheDocument()
  })

  it('looks at the day of the one session when it is not the proposal’s own day', async () => {
    getEventsForDayMock.mockResolvedValue([eventOn('Night shift', 9, 6, 9)])
    draw({ ...SLOT, recurrence: 'weekly', recurrenceDays: ['Fri'] })
    await answered()
    expect(getEventsForDayMock).toHaveBeenCalledExactlyOnceWith(localDayRange(jan(9)))
    expect(getEventsForWeekMock).not.toHaveBeenCalled()
    expect(screen.queryByTestId(STRIP)).not.toBeInTheDocument()
    expect(screen.getByTestId(DAY_COLUMN)).toBeInTheDocument()
    expect(warning()).toContain('This overlaps a fixed event: Night shift.')
  })
})

describe('repeating event card: fixed events in the first week', () => {
  it('says it is checking the week, and offers no ✓ yet', () => {
    getEventsForWeekMock.mockReturnValue(new Promise(() => undefined))
    draw(MON_FRI)
    expect(screen.getByRole('status')).toHaveTextContent(CHECKING_WEEK)
    expect(screen.queryByText(CHECKING_DAY)).not.toBeInTheDocument()
    expect(screen.queryByRole('button', CONFIRM)).not.toBeInTheDocument()
    expect(screen.getByRole('button', DENY)).toBeInTheDocument()
  })

  it.each([
    ['a daily', DAILY, 8],
    ['a weekly', MON_FRI, 9],
    ['a weekly starting after its first day', TUE_THU, 8],
  ])(
    'warns about a fixed event on a later day of %s proposal, and can still add it',
    async (_, proposal, day) => {
      getEventsForWeekMock.mockResolvedValue([eventOn('Night shift', day, 6, 9)])
      const user = userEvent.setup()
      draw(proposal)
      await answered()
      expect(warning()).toContain('This overlaps a fixed event: Night shift.')
      expect(screen.queryByRole('button', CONFIRM)).not.toBeInTheDocument()

      await user.click(screen.getByRole('button', { name: 'Add anyway' }))
      expect(createSeriesMock).not.toHaveBeenCalled()
      await confirm(user)
      expect(createSeriesMock).toHaveBeenCalledOnce()
    },
  )

  it('names each fixed event once, however many sessions it meets', async () => {
    getEventsForWeekMock.mockResolvedValue([
      eventOn('Night shift', 6, 6, 9),
      eventOn('Night shift', 8, 6, 9),
      eventOn('Choir', 10, 7, 8),
    ])
    draw(DAILY)
    await answered()
    expect(warning()).toContain('This overlaps fixed events:')
    expect(warning().match(/Night shift/g)).toHaveLength(1)
    expect(warning().match(/Choir/g)).toHaveLength(1)
  })

  it.each([
    ['on a day without a session', MON_FRI, eventOn('Dentist', 7, 7, 8)],
    ['on the first day, which has no session', TUE_THU, eventOn('Dentist', 5, 7, 8)],
    ['after a daily run has ended', { ...DAILY, recurrenceCount: 3 }, eventOn('Dentist', 8, 7, 8)],
    ['that only touches a session', DAILY, eventOn('Dentist', 8, 6, 7)],
    ['that can be moved', DAILY, eventOn('Dentist', 8, 7, 8, false)],
  ])('does not warn about an event %s', async (_, proposal, event) => {
    getEventsForWeekMock.mockResolvedValue([event])
    draw(proposal)
    await screen.findByRole('button', CONFIRM)
    expect(getEventsForWeekMock).toHaveBeenCalledOnce()
    expect(warning()).toBe('')
    expect(screen.queryByRole('button', { name: 'Add anyway' })).not.toBeInTheDocument()
  })

  it('offers ✓ with no warning when the week could not be read, and reports the failure', async () => {
    const offline = new Error('offline')
    getEventsForWeekMock.mockRejectedValue(offline)
    draw(MON_FRI)
    expect(await screen.findByRole('button', CONFIRM)).toBeInTheDocument()
    expect(getEventsForWeekMock).toHaveBeenCalledOnce()
    expect(getEventsForDayMock).not.toHaveBeenCalled()
    expect(warning()).toBe('')
    expect(noticeSignedOutMock).toHaveBeenCalledWith(offline)
    expect(
      screen.getByText('Your own events could not be loaded, so only the new sessions are shown.'),
    ).toBeInTheDocument()
    expect(sessionDays()).toEqual([jan(5), jan(9)])
  })
})

describe('repeating event card: the week strip', () => {
  it('is drawn at once in place of the day column, then takes the person’s events', async () => {
    let answer: (events: readonly DayEvent[]) => void = () => undefined
    getEventsForWeekMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    draw(MON_FRI)
    expect(screen.getByTestId(STRIP)).toBeInTheDocument()
    expect(sessionDays()).toEqual([jan(5), jan(9)])
    expect(variants()).toEqual(['ghost', 'ghost'])
    expect(blocks()).toHaveLength(2)

    answer([eventOn('Groceries', 9, 7, 8, false)])
    await screen.findByRole('button', CONFIRM)
    expect(blocks()).toHaveLength(3)
    expect(screen.getByText('Overlaps an event you can move: Groceries (Fri).')).toBeInTheDocument()
    expect(screen.queryByTestId(DAY_COLUMN)).not.toBeInTheDocument()
    expect(screen.getByText('Repeats weekly · Mon · Fri · 8 weeks')).toBeInTheDocument()
  })

  it('starts on the proposal’s date even when that day has no session', async () => {
    draw(TUE_THU)
    await answered()
    expect(sessionDays()).toEqual([jan(6), jan(8)])
    expect(screen.getByTestId(STRIP).getAttribute('aria-label')).toMatch(
      /^First week, Mon 5 Jan to Sun 11 Jan: 2 new sessions/,
    )
    expect(screen.getByText('Repeats weekly · Tue · Thu')).toBeInTheDocument()
  })

  it('turns confirmed once the series is added', async () => {
    const { onEventResolved } = draw(DAILY)
    await confirm()
    expect(variants()).toEqual(Array.from({ length: 7 }, () => 'confirmed'))
    expect(screen.getByText('Repeats daily')).toBeInTheDocument()
    expect(onEventResolved).toHaveBeenCalledExactlyOnceWith('tc1', 'confirmed', undefined)
  })

  it('takes the sessions out once denied, and sends the same line as before', async () => {
    getEventsForWeekMock.mockResolvedValue([eventOn('Groceries', 7, 8, 9, false)])
    const { append, onEventResolved } = draw(MON_FRI)
    await answered()
    await deny()
    expect(screen.getByTestId(STRIP)).toBeInTheDocument()
    expect(sessions()).toEqual([])
    expect(blocks()).toHaveLength(1)
    expect(append).toHaveBeenCalledExactlyOnceWith({
      role: 'user',
      content: `[DENY] ${TITLE} — ${DATE} 07:00–07:30 (recurring)`,
    })
    expect(onEventResolved).toHaveBeenCalledExactlyOnceWith('tc1', 'denied')
    expect(createSeriesMock).not.toHaveBeenCalled()
  })

  it('has no axe violations while open with both warnings, once added and once denied', async () => {
    getEventsForWeekMock.mockResolvedValue([
      eventOn('Night shift', 9, 6, 9),
      eventOn('Groceries', 5, 7, 8, false),
    ])
    const user = userEvent.setup()
    const first = draw(MON_FRI)
    await answered()
    expect(screen.getByTestId(STRIP)).toBeInTheDocument()
    expect(await axe(document.body)).toHaveNoViolations()
    await user.click(screen.getByRole('button', { name: 'Add anyway' }))
    await confirm(user)
    expect(await axe(document.body)).toHaveNoViolations()
    first.unmount()

    draw(MON_FRI)
    await answered()
    await deny(user)
    expect(await axe(document.body)).toHaveNoViolations()
  })
})

describe('repeating event card: what Confirm writes', () => {
  it('sends createSeries the same input as before', async () => {
    draw({ ...MON_FRI, description: 'Ten easy minutes' })
    await confirm()
    expect(createSeriesMock).toHaveBeenCalledExactlyOnceWith({
      title: TITLE,
      description: 'Ten easy minutes',
      freq: 'weekly',
      weekdays: [1, 5],
      startMinutes: 7 * 60,
      durationMin: 30,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      anchorStartAt: new Date(2026, 0, 5, 7, 0).toISOString(),
      // Eight weeks from the first day end on Sunday 1 March.
      until: new Date(2026, 2, 1, 23, 59, 59, 999),
    })
    expect(createEventMock).not.toHaveBeenCalled()
  })

  /** The local days the series made from `input` has in the seven from `date` on. */
  function seriesDays(input: unknown, date: string): readonly string[] {
    const { freq, weekdays, startMinutes, durationMin, timeZone, until, anchorStartAt } =
      createSeriesSchema.parse(input)
    const series = {
      title: TITLE,
      details: [],
      dayVariants: [],
      freq,
      weekdays,
      startMinutes,
      durationMin,
      timeZone,
      until,
      generatedThrough: new Date(anchorStartAt!.getTime() - 1),
    } as unknown as GenerationSeries
    const from = parseLocalDate(date)
    const window = { from, to: addLocalDays(from, 7) }
    return generateSeriesSeeds({ series, window }).map(({ startAt }) => formatLocalDate(startAt!))
  }

  it.each([
    ['daily with no end', DAILY, 7],
    ['daily with a count under seven', { ...DAILY, recurrenceCount: 3 }, 3],
    ['daily with a count over seven', { ...DAILY, recurrenceCount: 20 }, 7],
    ['weekly for eight weeks', MON_FRI, 2],
    ['weekly without the first day’s weekday', TUE_THU, 2],
    [
      'weekly from a Wednesday, with a Monday in the next week',
      { ...SLOT, date: jan(7), recurrence: 'weekly', recurrenceDays: ['Mon', 'Wed'] },
      2,
    ],
  ])('draws the sessions the series makes: %s', async (_, proposal, count) => {
    draw(proposal)
    await answered()
    const drawn = sessionDays()
    expect(drawn).toHaveLength(count)
    await confirm()
    const [input] = createSeriesMock.mock.calls[0]!
    expect(drawn).toEqual(seriesDays(input, proposal.date))
  })

  describe('across a clock change', () => {
    const HOST_ZONE = process.env['TZ']

    beforeEach(() => {
      process.env['TZ'] = 'America/New_York'
    })

    afterEach(() => {
      if (HOST_ZONE === undefined) delete process.env['TZ']
      else process.env['TZ'] = HOST_ZONE
    })

    // The clocks change on Sunday 8 March and Sunday 1 November 2026.
    it.each([
      ['forward', '2026-03-05'],
      ['back', '2026-10-29'],
    ])('draws the sessions the series makes: clocks go %s', async (_, date) => {
      draw({ ...DAILY, date })
      await answered()
      const drawn = sessionDays()
      expect(drawn).toHaveLength(7)
      await confirm()
      const [input] = createSeriesMock.mock.calls[0]!
      expect(input).toMatchObject({ timeZone: 'America/New_York' })
      expect(drawn).toEqual(seriesDays(input, date))
    })
  })
})
