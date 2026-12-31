import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent, { type UserEvent } from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DayEvent } from './day-proposal-preview'

// The card Cy's proposeHabit draws, tested through the renderer the chat uses:
// what the person reads, what Confirm sends, and what the chat is told.

const { getEventsForWeekMock, createSeriesMock, noticeSignedOutMock } = vi.hoisted(() => ({
  getEventsForWeekMock: vi.fn(),
  createSeriesMock: vi.fn(),
  noticeSignedOutMock: vi.fn<(error: unknown) => boolean>(),
}))
// Not drawn here, and its actions would pull in the server environment.
vi.mock('@/components/cards/schedule-suggestion', () => ({ ScheduleSuggestion: () => null }))
vi.mock('@/server/actions/day-events', () => ({
  getEventsForDay: vi.fn(async () => []),
  getEventsForWeek: getEventsForWeekMock,
}))
vi.mock('@/server/actions/series', () => ({ createSeries: createSeriesMock }))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/chat-action', () => ({ confirmProposedAction: vi.fn() }))
vi.mock('@/server/actions/measures', () => ({ logMeasureEntry: vi.fn() }))
vi.mock('@/server/actions/session-walk', () => ({ saveWalkCheckIn: vi.fn() }))
vi.mock('@/lib/client-error', () => ({ reportBoundaryError: vi.fn(), sendClientError: vi.fn() }))
vi.mock('@/lib/signed-out-notice', () => ({ noticeSignedOut: noticeSignedOutMock }))

import { createEvent } from '@/server/actions/events'
import { UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import { createSeriesSchema } from '@/lib/schemas/series'
import type { HabitProposal } from '@/lib/chat/habit-proposal'
import { ClockSettingProvider } from './clock-setting'
import { ProposeHabitResult, ToolResultRenderer } from './tool-result-renderer'

const DOSE = { kind: 'sets', sets: 3, repsMin: 8, repsMax: 12, restSec: 60 }

function planBlock(...names: readonly string[]) {
  return {
    id: 'plan',
    kind: 'exercise',
    shared: false,
    plan: {
      routes: [
        {
          id: 'main',
          name: 'Main',
          items: names.map((name, index) => ({ id: `i${index}`, name, dose: DOSE, cues: [] })),
        },
      ],
    },
  }
}
const LOWER = planBlock('Goblet squat', 'Glute bridge')
const UPPER = planBlock('Incline push-up', 'Band row')
const NOTE = { id: 'note', kind: 'note', text: 'Bring water', shared: false }

// 2026-01-05 is a Monday.
const MON = { day: 'Mon', date: '2026-01-05', start: '18:00', end: '18:30', minutes: 30 }
const WED = { day: 'Wed', date: '2026-01-07', start: '18:30', end: '19:15', minutes: 45 }
const FRI = { day: 'Fri', date: '2026-01-09', start: '18:00', end: '18:30', minutes: 30 }
const HABIT = {
  title: 'Strength basics',
  date: '2026-01-05',
  weeklyTarget: 3,
  sessions: [
    { ...MON, details: [LOWER, NOTE] },
    { ...WED, title: 'Upper body', details: [UPPER, NOTE] },
    { ...FRI, details: [LOWER, NOTE] },
  ],
}
const SUMMARY =
  'Strength basics — habit from 2026-01-05, Mon 18:00–18:30, Wed 18:30–19:15, Fri 18:00–18:30'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const CONFIRM = { name: /^Confirm: / }
const DENY = { name: /^Deny: / }
const HOST_ZONE = process.env['TZ']

function draw(result: unknown = HABIT, append = vi.fn()) {
  const view = render(
    <main>
      <ToolResultRenderer
        toolInvocation={{ toolCallId: 'c1', toolName: 'proposeHabit', result }}
        append={append}
      />
    </main>,
  )
  return { ...view, append }
}

/** The list row of the session on `day`, as the card writes the day. */
function sessionRow(day: string): HTMLElement {
  return screen.getByText((text) => text.startsWith(`${day} · `)).closest('li')!
}

/** Presses ✓ once the week was checked, and waits for the write to be asked for. */
async function confirm(user = userEvent.setup()): Promise<Record<string, unknown>> {
  await user.click(await screen.findByRole('button', CONFIRM))
  await waitFor(() => expect(createSeriesMock).toHaveBeenCalled())
  return createSeriesMock.mock.calls.at(-1)![0] as Record<string, unknown>
}

/** A fixed event on a local day of January 2026, at local times. */
function fixedOn(title: string, day: number, from: number, to: number): DayEvent {
  return {
    id: `${title}-${day}`,
    title,
    start: new Date(2026, 0, day, from).toISOString(),
    end: new Date(2026, 0, day, to).toISOString(),
    fixed: true,
    allDay: false,
  }
}

beforeEach(() => {
  // The card leaves the year out of a date in this one.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 0, 2, 12) })
  vi.clearAllMocks()
  getEventsForWeekMock.mockReset().mockResolvedValue([])
  createSeriesMock.mockReset().mockResolvedValue({ data: { id: 's1', title: HABIT.title } })
  noticeSignedOutMock.mockReset().mockReturnValue(false)
})

afterEach(() => {
  vi.useRealTimers()
  if (HOST_ZONE === undefined) delete process.env['TZ']
  else process.env['TZ'] = HOST_ZONE
})

describe('habit proposal card: what it shows', () => {
  it('names the habit, its days, its target and its start', async () => {
    draw()
    await screen.findByRole('button', CONFIRM)
    expect(screen.getByText('Strength basics')).toBeInTheDocument()
    expect(screen.getByText('Habit · Mon · Wed · Fri · 3 a week')).toBeInTheDocument()
    expect(screen.getByText('Starts Mon, Jan 5')).toBeInTheDocument()
  })

  it('shows the description and creates the habit with it', async () => {
    draw({ ...HABIT, description: 'Build a base at home' })
    expect(await screen.findByText('Build a base at home')).toBeInTheDocument()
    expect(await confirm()).toMatchObject({ description: 'Build a base at home' })
  })

  it('says how many weeks it runs when it has an end', async () => {
    draw({ ...HABIT, weeks: 8 })
    expect(await screen.findByText('Starts Mon, Jan 5 · 8 weeks')).toBeInTheDocument()
  })

  it('keeps a number on the same line as the word it counts', async () => {
    const { container } = draw({ ...HABIT, weeks: 8 })
    await screen.findByRole('button', CONFIRM)
    expect(container.textContent).toContain('3\u00a0a\u00a0week')
    expect(container.textContent).toContain('8\u00a0weeks')
  })

  it('shows each session with its day, date, time, own title and block lines', async () => {
    draw()
    await screen.findByRole('button', CONFIRM)
    expect(sessionRow('Mon, Jan 5')).toHaveTextContent('Mon, Jan 5 · 6:00 PM – 6:30 PM')
    expect(sessionRow('Fri, Jan 9')).toHaveTextContent('Fri, Jan 9 · 6:00 PM – 6:30 PM')
    expect(sessionRow('Mon, Jan 5')).toHaveTextContent('2 items · Goblet squat, Glute bridge')
    const wednesday = sessionRow('Wed, Jan 7')
    expect(wednesday).toHaveTextContent('Wed, Jan 7 · 6:30 PM – 7:15 PM')
    expect(wednesday).toHaveTextContent('Upper body')
    expect(wednesday).toHaveTextContent('2 items · Incline push-up, Band row')
    expect(wednesday).toHaveTextContent('Bring water')
  })

  it('shows the times by the 24-hour clock for a person who set it', async () => {
    render(
      <ClockSettingProvider use24h>
        <ToolResultRenderer
          toolInvocation={{ toolCallId: 'c1', toolName: 'proposeHabit', result: HABIT }}
          append={vi.fn()}
        />
      </ClockSettingProvider>,
    )
    await screen.findByRole('button', CONFIRM)
    expect(sessionRow('Wed, Jan 7')).toHaveTextContent('Wed, Jan 7 · 18:30 – 19:15')
  })

  it('names the year of a habit that starts in another one', async () => {
    vi.setSystemTime(new Date(2025, 11, 30, 12))
    draw()
    await screen.findByRole('button', CONFIRM)
    expect(screen.getByText('Starts Mon, Jan 5, 2026')).toBeInTheDocument()
  })

  it('draws no card for a proposal the tool refused', () => {
    draw({ error: 'Two sessions on Mon' })
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(getEventsForWeekMock).not.toHaveBeenCalled()
  })
})

describe('habit proposal card: the plan', () => {
  it('keeps a plan closed until asked, then opens it under its own day', async () => {
    const user = userEvent.setup()
    draw()
    const wednesday = within(sessionRow('Wed, Jan 7'))
    const toggle = wednesday.getByRole('button', { name: /show plan/i })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('list', { name: 'Plan items' })).not.toBeInTheDocument()

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const items = wednesday.getByRole('list', { name: 'Plan items' })
    expect(within(items).getByText('Incline push-up')).toBeInTheDocument()
    expect(within(items).queryByText('Goblet squat')).not.toBeInTheDocument()

    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('list', { name: 'Plan items' })).not.toBeInTheDocument()
  })

  it('puts one toggle on every day that has a plan, after that day’s own lines', () => {
    draw({ ...HABIT, sessions: [{ ...MON, details: [LOWER, NOTE] }, WED, HABIT.sessions[2]] })
    expect(
      screen
        .getAllByRole('button', { name: /show plan/i })
        .map((toggle) => toggle.getAttribute('aria-label')),
    ).toEqual(['Show plan: Mon, Strength basics', 'Show plan: Fri, Strength basics'])
    const monday = sessionRow('Mon, Jan 5')
    const toggle = within(monday).getByRole('button')
    const note = within(monday).getByText('Bring water')
    expect(note.compareDocumentPosition(toggle)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
    expect(within(sessionRow('Wed, Jan 7')).queryByRole('button')).not.toBeInTheDocument()
  })

  it('heads the card with the habit, one level above the names in an open plan', async () => {
    const user = userEvent.setup()
    draw()
    expect(screen.getByRole('heading', { level: 2 })).toHaveTextContent('Strength basics')
    await user.click(within(sessionRow('Wed, Jan 7')).getByRole('button', { name: /show plan/i }))
    expect(screen.getByRole('heading', { level: 3, name: 'Incline push-up' })).toBeInTheDocument()
  })

  it('says once, at the end, that the plans are not medical advice, open or closed', async () => {
    const user = userEvent.setup()
    draw()
    const line = screen.getByText('This plan is not medical advice.')
    for (const toggle of screen.getAllByRole('button', { name: /show plan/i })) {
      await user.click(toggle)
    }
    expect(screen.getAllByRole('list', { name: 'Plan items' })).toHaveLength(3)
    expect(screen.getAllByText('This plan is not medical advice.')).toEqual([line])
    expect(sessionRow('Fri, Jan 9').compareDocumentPosition(line)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    )
  })

  it('names the habit after the visible text, and points at what it opens', async () => {
    const user = userEvent.setup()
    draw()
    const toggle = screen.getByRole('button', { name: 'Show plan: Wed, Strength basics' })
    const region = document.getElementById(toggle.getAttribute('aria-controls') ?? '')
    expect(region).not.toBeNull()
    expect(region).not.toBeVisible()
    await user.click(toggle)
    expect(region).toBeVisible()
    expect(within(region!).getByText('Incline push-up')).toBeInTheDocument()
    const regions = screen
      .getAllByRole('button', { name: /show plan/i })
      .map((button) => button.getAttribute('aria-controls'))
    expect(new Set(regions).size).toBe(regions.length)
  })

  it('is tall enough to hit with a mouse', () => {
    draw()
    for (const toggle of screen.getAllByRole('button', { name: /show plan/i })) {
      expect(toggle).toHaveClass('min-h-6')
    }
  })

  it('offers no plan for a habit without exercises', async () => {
    draw({ ...HABIT, sessions: [MON, { ...WED, details: [NOTE] }] })
    await screen.findByRole('button', CONFIRM)
    expect(screen.queryByRole('button', { name: /show plan/i })).not.toBeInTheDocument()
    expect(screen.queryByText('This plan is not medical advice.')).not.toBeInTheDocument()
  })
})

describe('habit proposal card: confirm', () => {
  it('creates one tracked weekly series the action accepts, and no event', async () => {
    draw()
    const payload = await confirm()
    expect(createSeriesSchema.safeParse(payload).error).toBeUndefined()
    expect(payload).toMatchObject({
      title: 'Strength basics',
      tracked: true,
      weeklyTarget: 3,
      freq: 'weekly',
      startMinutes: 18 * 60,
      durationMin: 30,
      details: [LOWER, NOTE],
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      anchorStartAt: new Date(2026, 0, 5, 18, 0).toISOString(),
    })
    expect([...(payload.weekdays as number[])].sort()).toEqual([1, 3, 5])
    expect(payload.until ?? null).toBeNull()
    // The account's default decides who sees it.
    expect(payload).not.toHaveProperty('visibility')
    expect(createSeriesMock).toHaveBeenCalledOnce()
    expect(createEvent).not.toHaveBeenCalled()
  })

  it('sends only what differs, for the days that differ', async () => {
    draw()
    const payload = await confirm()
    expect(payload.dayVariants).toEqual([
      {
        weekday: 3,
        title: 'Upper body',
        startMinutes: 18 * 60 + 30,
        durationMin: 45,
        details: [UPPER, NOTE],
      },
    ])
  })

  it('sends one changed key for a day that differs in one thing', async () => {
    draw({ ...HABIT, sessions: [MON, { ...FRI, start: '07:00', end: '07:30' }] })
    const payload = await confirm()
    expect(payload.dayVariants).toEqual([{ weekday: 5, startMinutes: 7 * 60 }])
  })

  it('sends no day variants when every day is the same', async () => {
    draw({ ...HABIT, sessions: [MON, FRI] })
    const payload = await confirm()
    expect(payload.dayVariants ?? []).toEqual([])
    expect(createSeriesSchema.safeParse(payload).success).toBe(true)
  })

  it('empties the details of a day that has none, so it does not show the first day’s plan', async () => {
    draw({ ...HABIT, sessions: [{ ...MON, details: [LOWER] }, FRI] })
    const payload = await confirm()
    expect(payload.dayVariants).toEqual([{ weekday: 5, details: [] }])
    expect(createSeriesSchema.safeParse(payload).success).toBe(true)
  })

  it('starts on the first session, with later weekdays that come earlier in the week', async () => {
    const nextMonday = { ...MON, date: '2026-01-12', start: '07:00', end: '07:30' }
    draw({ ...HABIT, date: '2026-01-07', sessions: [WED, FRI, nextMonday] })
    const payload = await confirm()
    expect(createSeriesSchema.safeParse(payload).error).toBeUndefined()
    expect(payload.anchorStartAt).toBe(new Date(2026, 0, 7, 18, 30).toISOString())
    expect(payload.dayVariants).toEqual([
      { weekday: 1, startMinutes: 7 * 60, durationMin: 30 },
      { weekday: 5, startMinutes: 18 * 60, durationMin: 30 },
    ])
  })

  it('keeps the own title of the first session, on its day only', async () => {
    draw({ ...HABIT, sessions: [{ ...MON, title: 'Lower body' }, FRI] })
    const payload = await confirm()
    expect(payload.title).toBe('Strength basics')
    expect(payload.dayVariants).toEqual([{ weekday: 1, title: 'Lower body' }])
  })

  it('ends after the weeks it runs, on the last day of the last week', async () => {
    draw({ ...HABIT, weeks: 8 })
    const payload = await confirm()
    const until = new Date(payload.until as Date)
    expect([until.getFullYear(), until.getMonth(), until.getDate()]).toEqual([2026, 2, 1])
    expect(createSeriesSchema.safeParse(payload).success).toBe(true)
  })

  it('anchors a start inside a clock change where the calendar puts the slot', async () => {
    process.env['TZ'] = 'America/New_York'
    const inGap = { day: 'Sun', date: '2026-03-08', start: '02:30', end: '03:00', minutes: 30 }
    draw({ ...HABIT, date: '2026-03-08', weeklyTarget: 1, sessions: [inGap] })
    const payload = await confirm()
    expect(payload).toMatchObject({
      startMinutes: 150,
      durationMin: 30,
      anchorStartAt: '2026-03-08T07:00:00.000Z',
    })
  })

  it('tells the chat the habit is made and shows Added', async () => {
    const { append } = draw()
    await confirm()
    expect(await screen.findByText('Added')).toBeInTheDocument()
    expect(append).toHaveBeenCalledExactlyOnceWith({
      role: 'user',
      content: `[CONFIRMED] ${SUMMARY}`,
    })
    expect(screen.queryByRole('button', CONFIRM)).not.toBeInTheDocument()
  })

  it.each([
    ['answers an error', () => createSeriesMock.mockResolvedValueOnce({ error: 'Nope' })],
    ['fails to answer', () => createSeriesMock.mockRejectedValueOnce(new Error('offline'))],
  ])('when the action %s, Retry sends the same habit under the same id', async (_, fail) => {
    fail()
    const user = userEvent.setup()
    const { append } = draw()
    const first = await confirm(user)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(append).not.toHaveBeenCalled()

    await user.click(screen.getByRole('button', { name: 'Retry' }))
    await screen.findByText('Added')
    expect(createSeriesMock).toHaveBeenCalledTimes(2)
    expect(first.id).toMatch(UUID)
    expect(createSeriesMock.mock.calls[1]![0]).toEqual(first)
  })

  it('gives two cards different ids', async () => {
    const first = draw()
    const one = await confirm()
    first.unmount()
    createSeriesMock.mockClear()
    draw()
    const other = await confirm()
    expect(other.id).toMatch(UUID)
    expect(other.id).not.toBe(one.id)
  })

  it('says the habit may be saved when the create gets no answer', async () => {
    createSeriesMock.mockRejectedValueOnce(new Error('offline'))
    draw()
    await confirm()
    expect(await screen.findByRole('alert')).toHaveTextContent(UNCONFIRMED_NOTICE)
    expect(screen.queryByText("Couldn't create the habit. Try again.")).not.toBeInTheDocument()
  })

  it('stays open when the person was signed out', async () => {
    createSeriesMock.mockRejectedValueOnce(new Error('signed out'))
    noticeSignedOutMock.mockReturnValue(true)
    const { append } = draw()
    await confirm()
    await waitFor(() => expect(screen.getByRole('button', CONFIRM)).toBeEnabled())
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(append).not.toHaveBeenCalled()
  })
})

// The popup keeps an undecided card and hands it to /chat on Expand.
describe('habit proposal card: carried from the popup to /chat', () => {
  function drawReporting() {
    const onHabitProposed = vi.fn()
    const onEventResolved = vi.fn()
    const { unmount } = render(
      <ToolResultRenderer
        toolInvocation={{ toolCallId: 'c1', toolName: 'proposeHabit', result: HABIT }}
        append={vi.fn()}
        onHabitProposed={onHabitProposed}
        onEventResolved={onEventResolved}
      />,
    )
    return { onHabitProposed, onEventResolved, unmount }
  }

  it('reports itself once, with the id its Confirm sends, and that it was added', async () => {
    const { onHabitProposed, onEventResolved } = drawReporting()
    const payload = await confirm()
    await screen.findByText('Added')
    expect(onHabitProposed).toHaveBeenCalledExactlyOnceWith({
      toolCallId: 'c1',
      seriesId: payload.id,
      proposal: HABIT,
    })
    expect(onEventResolved).toHaveBeenCalledExactlyOnceWith('c1', 'confirmed')
  })

  it('reports a denial, so the declined card is not carried', async () => {
    const user = userEvent.setup()
    const { onEventResolved } = drawReporting()
    await user.click(screen.getByRole('button', DENY))
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(onEventResolved).toHaveBeenCalledExactlyOnceWith('c1', 'denied')
  })

  // The first Confirm may have reached the server while the answer was lost. The
  // server answers a repeated id with the stored series when nothing else differs.
  it('sends from the carried card exactly what the first card sent, id included', async () => {
    createSeriesMock.mockResolvedValueOnce({ error: 'Lost' })
    const { onHabitProposed, unmount } = drawReporting()
    const first = await confirm()
    await screen.findByRole('alert')
    const carried = onHabitProposed.mock.calls[0]![0] as {
      toolCallId: string
      seriesId: string
      proposal: HabitProposal
    }
    unmount()
    createSeriesMock.mockClear()
    render(<ProposeHabitResult {...structuredClone(carried)} append={vi.fn()} />)
    expect(await confirm()).toEqual(first)
  })
})

describe('habit proposal card: sharing on Confirm', () => {
  const SHARED = {
    ...HABIT,
    sessions: [{ ...MON, details: [{ ...NOTE, shared: true }] }],
    weeklyTarget: 1,
  }

  it('asks the server to follow the setting it has now', async () => {
    draw(SHARED)
    expect(await confirm()).toMatchObject({
      details: [{ id: 'note', shared: true }],
      detailsFollowSetting: true,
    })
  })

  it('sends the blocks as chosen when the sharing was asked for', async () => {
    draw({ ...SHARED, sharingAsked: true })
    expect(await confirm()).toMatchObject({
      details: [{ id: 'note', shared: true }],
      detailsFollowSetting: false,
    })
  })
})

describe('habit proposal card: deny', () => {
  it('sends the habit and the reason, and creates nothing', async () => {
    const user = userEvent.setup()
    const { append } = draw()
    await user.click(screen.getByRole('button', DENY))
    await user.type(screen.getByPlaceholderText('Why not? (optional)'), 'Three days is too many')
    await user.click(screen.getByRole('button', { name: 'Send' }))
    expect(append).toHaveBeenCalledExactlyOnceWith({
      role: 'user',
      content: `[DENY] ${SUMMARY} reason: Three days is too many`,
      reason: 'Three days is too many',
    })
    expect(screen.getByText('Declined')).toBeInTheDocument()
    expect(createSeriesMock).not.toHaveBeenCalled()
  })

  it('goes back to the open card on Cancel', async () => {
    const user = userEvent.setup()
    const { append } = draw()
    await user.click(await screen.findByRole('button', DENY))
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    expect(screen.getByRole('button', CONFIRM)).toBeInTheDocument()
    expect(append).not.toHaveBeenCalled()
  })
})

describe('habit proposal card: fixed events in the first week', () => {
  it('offers no ✓ while the week is being checked', async () => {
    getEventsForWeekMock.mockReturnValue(new Promise(() => undefined))
    draw()
    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Checking your week…'))
    expect(screen.queryByRole('button', CONFIRM)).not.toBeInTheDocument()
    expect(screen.getByRole('button', DENY)).toBeInTheDocument()
  })

  it('looks the week up once, over a range that holds every session', async () => {
    const { rerender } = draw()
    await screen.findByRole('button', CONFIRM)
    rerender(
      <main>
        <ToolResultRenderer
          toolInvocation={{
            toolCallId: 'c1',
            toolName: 'proposeHabit',
            result: structuredClone(HABIT),
          }}
          append={vi.fn()}
        />
      </main>,
    )
    await screen.findByRole('button', CONFIRM)
    expect(getEventsForWeekMock).toHaveBeenCalledOnce()
    const [range] = getEventsForWeekMock.mock.calls[0]! as [{ dayStart: string; dayEnd: string }]
    expect(Date.parse(range.dayStart)).toBeLessThanOrEqual(new Date(2026, 0, 5, 18).getTime())
    expect(Date.parse(range.dayEnd)).toBeGreaterThanOrEqual(new Date(2026, 0, 9, 18, 30).getTime())
  })

  it('offers ✓ with no warning when the week could not be read', async () => {
    getEventsForWeekMock.mockRejectedValue(new Error('offline'))
    draw()
    expect(await screen.findByRole('button', CONFIRM)).toBeInTheDocument()
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })

  it('warns about a fixed event on a later day, and adds only after "Add anyway"', async () => {
    getEventsForWeekMock.mockResolvedValue([fixedOn('Night shift', 9, 17, 23)])
    const user = userEvent.setup()
    draw()
    expect(await screen.findByText(/overlaps a fixed event: Night shift/)).toBeInTheDocument()
    expect(screen.queryByRole('button', CONFIRM)).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Add anyway' }))
    expect(createSeriesMock).not.toHaveBeenCalled()
    expect(screen.getByRole('button', CONFIRM)).toHaveFocus()
    await confirm(user)
    expect(await screen.findByText('Added')).toBeInTheDocument()
  })

  it('names each fixed event once, however many sessions it meets', async () => {
    getEventsForWeekMock.mockResolvedValue([
      fixedOn('Night shift', 5, 17, 23),
      fixedOn('Night shift', 7, 17, 23),
      fixedOn('Choir', 9, 18, 20),
    ])
    draw()
    await screen.findByRole('button', { name: 'Add anyway' })
    const warning = screen.getByRole('status').textContent
    expect(warning.match(/Night shift/g)).toHaveLength(1)
    expect(warning.match(/Choir/g)).toHaveLength(1)
  })

  it('does not warn about flexible events, days off, or a fixed event that only touches', async () => {
    getEventsForWeekMock.mockResolvedValue([
      { ...fixedOn('Groceries', 5, 18, 19), fixed: false },
      fixedOn('Dentist', 6, 18, 19),
      fixedOn('Board call', 9, 17, 18),
    ])
    draw()
    expect(await screen.findByRole('button', CONFIRM)).toBeInTheDocument()
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
  })
})

describe('habit proposal card: accessibility', () => {
  it('has no axe violations while open, with a plan shown, while denying and once added', async () => {
    const user = userEvent.setup()
    draw()
    await screen.findByRole('button', CONFIRM)
    expect(await axe(document.body)).toHaveNoViolations()
    await user.click(screen.getByRole('button', { name: /show plan.*wed/i }))
    expect(await axe(document.body)).toHaveNoViolations()
    await user.click(screen.getByRole('button', DENY))
    expect(await axe(document.body)).toHaveNoViolations()
    await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await confirm(user)
    await screen.findByText('Added')
    expect(await axe(document.body)).toHaveNoViolations()
  })

  it('has no axe violations while it warns', async () => {
    getEventsForWeekMock.mockResolvedValue([fixedOn('Night shift', 7, 17, 23)])
    draw()
    await screen.findByRole('button', { name: 'Add anyway' })
    expect(await axe(document.body)).toHaveNoViolations()
  })
})

describe('habit proposal card: one answer at a time', () => {
  it('takes no Send, Cancel or Enter while the habit is being created', async () => {
    let answer: (result: unknown) => void = () => {}
    createSeriesMock.mockReturnValue(new Promise((resolve) => (answer = resolve)))
    const user = userEvent.setup()
    const { append } = draw()
    await user.click(await screen.findByRole('button', DENY))
    await confirm(user)

    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled()
    await user.click(screen.getByRole('button', { name: 'Send' }))
    await user.type(screen.getByRole('textbox'), 'Too late{Enter}')
    expect(append).not.toHaveBeenCalled()

    await act(async () => answer({ data: { id: 's1' } }))
    expect(append).toHaveBeenCalledExactlyOnceWith({
      role: 'user',
      content: `[CONFIRMED] ${SUMMARY}`,
    })
    expect(screen.getByText('Added')).toBeInTheDocument()
  })
})

describe('habit proposal card: keyboard and screen reader', () => {
  it('names the reason field', async () => {
    const user = userEvent.setup()
    draw()
    await user.click(await screen.findByRole('button', DENY))
    // An aria-label, since a placeholder alone is a name of last resort.
    expect(screen.getByRole('textbox', { name: 'Why not? (optional)' })).toHaveAttribute(
      'aria-label',
    )
  })

  it.each([
    ['Added', async (user: UserEvent) => void (await confirm(user))],
    [
      'Declined',
      async (user: UserEvent) => {
        await user.click(await screen.findByRole('button', DENY))
        await user.click(screen.getByRole('button', { name: 'Send' }))
      },
    ],
  ])('moves focus to "%s" when the pressed button goes away', async (outcome, answer) => {
    const user = userEvent.setup()
    draw()
    await answer(user)
    await screen.findByText(outcome)
    await waitFor(() => expect(document.activeElement).toHaveTextContent(outcome))
    expect(document.activeElement).not.toBe(document.body)
    expect(document.activeElement).toHaveTextContent(new RegExp(`^${outcome}$`))
    expect(document.activeElement).toHaveAttribute('tabindex', '-1')
  })
})
