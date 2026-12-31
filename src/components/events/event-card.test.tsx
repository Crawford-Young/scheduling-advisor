import { renderToString } from 'react-dom/server'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE, UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import { toast } from '@/lib/ui'
import { updateEvent } from '@/server/actions/events'
import { updateSeries } from '@/server/actions/series'
import {
  eventActionsRow,
  eventTableRow,
  seriesActionsRow,
  seriesTableRow,
} from '../../../tests/mocks/events-table-fixtures'
import type { EventsListRowData } from './event-table-rows'
import { EventCard } from './event-card'

const refreshMock = vi.fn()
vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))

const catchUpMock = vi.hoisted(() => vi.fn())
vi.mock('@/hooks/use-refresh-when-reachable', () => ({
  useRefreshWhenReachable: (refresh: () => void) => () => {
    catchUpMock()
    refresh()
  },
}))

vi.mock('@/server/actions/series', () => ({ updateSeries: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ updateEvent: vi.fn() }))
vi.mock('@/server/actions/series-merge', () => ({ undoSeriesMerge: vi.fn() }))

vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: vi.fn() },
}))

// The edit/delete/complete wiring is the shared hooks' (tested on their own);
// the card only has to call them and mount their dialogs.
const seriesActions = vi.hoisted(() => ({
  openEdit: vi.fn(),
  openDelete: vi.fn(),
  isPending: false,
  args: [] as unknown[],
}))
const eventActions = vi.hoisted(() => ({
  openEdit: vi.fn(),
  openDelete: vi.fn(),
  handleComplete: vi.fn(),
  completeLabel: 'Mark complete',
  isPending: false,
}))
vi.mock('@/components/habits/use-row-actions', () => ({
  useSeriesActions: (args: { series: { title: string } }) => {
    seriesActions.args.push(args)
    return {
      isPending: seriesActions.isPending,
      openEdit: seriesActions.openEdit,
      openDelete: seriesActions.openDelete,
      dialogs: <span data-testid="series-dialogs" data-title={args.series.title} />,
    }
  },
  useEventActions: (args: { event: { title: string } }) => ({
    isPending: eventActions.isPending,
    isComplete: false,
    completeLabel: eventActions.completeLabel,
    handleComplete: eventActions.handleComplete,
    openEdit: eventActions.openEdit,
    openDelete: eventActions.openDelete,
    dialogs: <span data-testid="event-dialogs" data-title={args.event.title} />,
  }),
}))

function renderCard(row: EventsListRowData, timeZone = 'UTC'): { readonly container: HTMLElement } {
  return render(
    <ul>
      <EventCard row={row} use24h={false} shareDetailsByDefault timeZone={timeZone} />
    </ul>,
  )
}

/** A series' entry with its events opened: what sits behind the expander is on screen. */
function renderOpen(row: EventsListRowData, timeZone = 'UTC'): { readonly container: HTMLElement } {
  return render(
    <ul>
      <EventCard
        row={row}
        use24h={false}
        shareDetailsByDefault
        timeZone={timeZone}
        seriesEvents={{ open: true, panel: null, onToggle: vi.fn() }}
      />
    </ul>,
  )
}

function card(): HTMLElement {
  return screen.getAllByRole('listitem')[0]!
}

function line(): HTMLElement {
  return card().querySelector('[data-part="meta"]')!
}

/** The pattern line as it is seen: without what only a screen reader gets. */
function visibleLine(): string {
  const shown = line().firstElementChild!.cloneNode(true) as HTMLElement
  shown.querySelector('.sr-only')!.remove()
  return (shown.textContent ?? '').replaceAll('\u00a0', ' ')
}

afterEach(() => {
  vi.useRealTimers()
})

beforeEach(() => {
  // Starts in this year name no year.
  vi.setSystemTime(new Date('2026-12-07T12:00:00.000Z'))
  vi.clearAllMocks()
  seriesActions.args = []
  eventActions.completeLabel = 'Mark complete'
  eventActions.isPending = false
  seriesActions.isPending = false
  vi.mocked(updateSeries).mockResolvedValue({ data: {} } as never)
  vi.mocked(updateEvent).mockResolvedValue({ data: {} } as never)
})

describe('EventCard — a series', () => {
  it('says the days, time, length and next start on its line, with no type word', () => {
    renderCard(seriesTableRow())
    expect(within(card()).getByRole('heading', { name: 'Morning run' })).toBeInTheDocument()
    expect(line()).toHaveTextContent('Mon, Wed, Fri · 7:00 AM · 30m')
    // Within a week: the weekday and time say which.
    expect(line()).toHaveTextContent('Next Wed 7:00 AM')
    expect(card()).not.toHaveTextContent(/Habit|Repeating/)
  })

  it.each([
    { nextStartIso: '2026-12-13T07:00:00.000Z', short: 'Next Sun 7:00 AM' },
    { nextStartIso: '2026-12-14T07:00:00.000Z', short: 'Next Dec 14, 7:00 AM' },
    // Another year, but under 11 months off: the year goes without saying.
    { nextStartIso: '2027-01-05T07:00:00.000Z', short: 'Next Jan 5, 7:00 AM' },
    { nextStartIso: '2027-11-07T07:00:00.000Z', short: 'Next Nov 7, 7:00 AM' },
    { nextStartIso: '2027-11-08T07:00:00.000Z', short: 'Next Nov 8, 2027, 7:00 AM' },
  ])('shortens the next start to "$short"', ({ nextStartIso, short }) => {
    renderCard(seriesTableRow({ nextStartIso }))
    expect(within(line()).getByText(short)).toHaveAttribute(
      'title',
      expect.stringMatching(/^Next .+7:00 AM$/),
    )
  })

  it('an all-day series is next on its own day, wherever it is read', () => {
    // Made in Denver: midnight there is 11 PM the day before in Los Angeles.
    const row = seriesTableRow({
      nextStartIso: '2027-01-05T07:00:00.000Z',
      nextAllDayEndIso: '2027-01-06T06:59:00.000Z',
    })
    renderOpen(row, 'America/Los_Angeles')
    expect(line()).toHaveTextContent('Next Jan 5, all day')
    expect(card()).toHaveTextContent('Next Jan 5, 2027 · All day')
    expect(card()).not.toHaveTextContent('Jan 4')
  })

  it('names the weekday of an all-day start within a week, and that it is all day', () => {
    renderCard(
      seriesTableRow({
        nextStartIso: '2026-12-09T00:00:00.000Z',
        nextAllDayEndIso: '2026-12-09T23:59:00.000Z',
      }),
    )
    expect(within(line()).getByText('Next Wed, all day')).toBeInTheDocument()
  })

  it('keeps the session counts and the full next start behind the expander', () => {
    renderCard(seriesTableRow({ upcomingCount: 12, pastCount: 34 }))
    expect(card()).not.toHaveTextContent('12 upcoming')
    cleanup()
    renderOpen(seriesTableRow({ upcomingCount: 12, pastCount: 34 }))
    expect(within(card()).getByText('12 upcoming · 34 past')).toBeInTheDocument()
    expect(within(card()).getByText('Next Dec 9, 7:00 AM')).toBeInTheDocument()
  })

  it('says "No events yet" for a series with no sessions at all', () => {
    renderOpen(seriesTableRow({ upcomingCount: 0, pastCount: 0, nextStartIso: null }))
    expect(within(card()).getByText('No events yet')).toBeInTheDocument()
    expect(card()).not.toHaveTextContent('0 upcoming')
  })

  it('cuts a long name with an ellipsis and keeps it reachable in full', () => {
    const title = 'A very long series name that cannot fit on one line of the list'
    renderOpen(seriesTableRow({ series: seriesActionsRow({ title }) }))
    const heading = within(card()).getByRole('heading', { name: title })
    expect(heading).toHaveClass('truncate', 'min-w-0')
    expect(heading).toHaveAttribute('title', title)
    // Touch has no tooltip: the opened entry writes it out.
    expect(within(card()).getByText(title, { selector: 'p' })).toHaveClass('wrap-anywhere')
  })

  it('orders its controls as the line reads: expander, days, switch, actions', () => {
    renderOpen(seriesTableRow())
    const names = [...card().querySelectorAll('button')].map(
      (button) => button.getAttribute('aria-label') ?? button.getAttribute('role'),
    )
    expect(names).toEqual([
      'Events, Morning run',
      'Mon, Wed, Fri: Morning run',
      'switch',
      'Edit series: Morning run',
      'Delete series: Morning run',
    ])
    const expander = within(card()).getByRole('button', { name: 'Events, Morning run' })
    expect(expander).toHaveAttribute('aria-expanded', 'true')
    expect(expander).toHaveClass('size-11', 'min-h-11')
  })

  // cybond-specs#46: the pattern in words, linked to the series.
  // In place, like the row's Edit: a link to /events?edit= would drop the list's view.
  it('opens the series from its pattern words, named with its title', async () => {
    renderCard(seriesTableRow())
    const words = within(card()).getByRole('button', { name: 'Mon, Wed, Fri: Morning run' })
    expect(words).toHaveTextContent('Mon, Wed, Fri')
    expect(within(card()).queryByRole('link', { name: /Mon, Wed, Fri/ })).toBeNull()
    await userEvent.click(words)
    expect(seriesActions.openEdit).toHaveBeenCalled()
  })

  it('ends the pattern line with the end date when the series has one', () => {
    renderCard(seriesTableRow({ series: seriesActionsRow({ until: '2026-08-01T12:00:00.000Z' }) }))
    expect(card()).toHaveTextContent('Mon, Wed, Fri · 7:00 AM · 30m · ends 8/1/2026')
  })

  it('names the clock its times are on when that is not the viewer’s', () => {
    renderCard(seriesTableRow({ zoneNote: 'Los Angeles time' }))
    expect(visibleLine()).toBe('Mon, Wed, Fri · 7:00 AM · 30m · Los Angeles time')
  })

  it('names that clock last under a series that lists several times', () => {
    renderOpen(
      seriesTableRow({
        zoneNote: 'Los Angeles time',
        series: seriesActionsRow({
          slots: [{ slot: 1, startMinutes: 1080, durationMin: 45, weekdays: [1] }],
        }),
      }),
    )
    const pieces = [...card().querySelectorAll('li')]
    expect(pieces.at(-1)).toHaveTextContent(/^Los Angeles time$/)
  })

  // sa#1173: several times or per-day variants read as short separate pieces.
  it('counts only the other times on the line, and lists everything when opened', () => {
    renderOpen(
      seriesTableRow({
        zoneNote: 'Los Angeles time',
        series: seriesActionsRow({
          slots: [{ slot: 1, startMinutes: 1080, durationMin: 45, weekdays: [1] }],
          dayVariants: [{ weekday: 3, title: 'Drills' }],
          until: '2026-08-01T12:00:00.000Z',
        }),
      }),
    )
    const tail = 'Los Angeles time · 1 variant · ends 8/1/2026'
    expect(visibleLine()).toBe(`Mon, Wed, Fri · 7:00 AM · 30m · +1 more · ${tail}`)
    // Never cut: outside the one box that may be.
    expect(within(line()).getByText('+1 more').closest('.truncate')).toBeNull()
    expect(within(line()).getByText('Los Angeles time').closest('.truncate')).toBeNull()
    expect(within(line()).getByText('1 variant · ends 8/1/2026')).toHaveClass('truncate')
    // A screen reader hears every time, not the count.
    const spoken = line().querySelector('span.sr-only')!
    expect(spoken.textContent).toBe(` · 7:00 AM · 30m · 6:00 PM · 45m (Mon) · ${tail}`)
    const pieces = [...card().querySelectorAll('li')].map((item) => item.textContent)
    expect(pieces).toEqual([
      '7:00 AM · 30m',
      '6:00 PM · 45m (Mon)',
      '1 variant',
      'ends 8/1/2026',
      'Los Angeles time',
    ])
  })

  it('cuts neither the days, the first time nor its length', () => {
    renderCard(seriesTableRow())
    for (const part of ['Mon, Wed, Fri', '7:00 AM', '30m']) {
      expect(within(line()).getByText(part).closest('.truncate')).toBeNull()
    }
  })

  it.each([
    ['nothing next', null, true],
    ['a next date', '2026-12-09T07:00:00.000Z', false],
  ])('gives the line the next date’s column with %s', (_, nextStartIso, spans) => {
    renderCard(seriesTableRow({ nextStartIso }))
    expect(line().firstElementChild!.classList.contains('xl:col-span-2')).toBe(spans)
  })

  it('counts no variant or end date as another time', () => {
    renderCard(
      seriesTableRow({
        series: seriesActionsRow({
          dayVariants: [{ weekday: 3, title: 'Drills' }],
          until: '2026-08-01T12:00:00.000Z',
        }),
      }),
    )
    expect(visibleLine()).toBe('Mon, Wed, Fri · 7:00 AM · 30m · 1 variant · ends 8/1/2026')
    expect(line()).not.toHaveTextContent('more')
  })

  // Touch has no hover: what the line cuts is written in full behind the expander.
  it.each([
    [{}, {}, 'Mon, Wed, Fri · 7:00 AM · 30m'],
    [
      { until: '2026-08-01T12:00:00.000Z' },
      { zoneNote: 'Los Angeles time' },
      'Mon, Wed, Fri · 7:00 AM · 30m · ends 8/1/2026 · Los Angeles time',
    ],
  ])('writes the days and time in full when opened (%o)', (series, row, full) => {
    renderOpen(seriesTableRow({ ...row, series: seriesActionsRow(series) }))
    expect(within(card()).getByText(full, { selector: 'p' })).toHaveClass('wrap-anywhere')
  })

  it('writes the days above the list of a series with several times', () => {
    renderOpen(
      seriesTableRow({
        series: seriesActionsRow({ slots: [{ slot: 1, startMinutes: 1080, durationMin: 45 }] }),
      }),
    )
    expect(within(card()).getByText('Mon, Wed, Fri', { selector: 'p' })).toBeInTheDocument()
  })

  it('keeps a series with one time and no variants on one line, with no list', () => {
    renderOpen(seriesTableRow())
    expect(card().querySelectorAll('li')).toHaveLength(0)
  })

  it('says "Every weekday" for a Monday-to-Friday series', () => {
    renderCard(seriesTableRow({ series: seriesActionsRow({ weekdays: [1, 2, 3, 4, 5] }) }))
    expect(card()).toHaveTextContent('Every weekday')
  })

  it('says "Every day" for a daily series', () => {
    renderCard(seriesTableRow({ series: seriesActionsRow({ freq: 'daily', weekdays: null }) }))
    expect(card()).toHaveTextContent('Every day')
  })

  it('names the goal the series works toward when opened, linked to the goal', () => {
    renderOpen(seriesTableRow({ goals: [{ id: 'goal-1', title: 'Run a marathon' }] }))
    expect(card()).toHaveTextContent(/for: Run a marathon/)
    expect(within(card()).getByRole('link', { name: 'Run a marathon' })).toHaveAttribute(
      'href',
      '/goals/goal-1',
    )
  })

  it('shows no "for:" line for a series linked to no goal', () => {
    renderOpen(seriesTableRow({ goals: [] }))
    expect(card()).not.toHaveTextContent('for:')
  })

  it.each([
    { usesGear: true, name: 'says where added gear goes on an undo of a series that uses gear' },
    { usesGear: false, name: 'leaves gear out of the undo of a series that does not use it' },
  ])('$name', async ({ usesGear }) => {
    renderOpen(
      seriesTableRow({
        series: seriesActionsRow({ title: 'Gym', usesGear }),
        undoMergeId: 'merge-1',
      }),
    )
    await userEvent.click(within(card()).getByRole('button', { name: 'Undo merge, Gym' }))
    const confirm = await screen.findByRole('alertdialog')
    const line = within(confirm).queryByText(/Gear you added to it moves to Other\./)
    expect(line !== null).toBe(usesGear)
  })

  it('offers "Undo merge" on a series whose merge can still be undone, and on no other', () => {
    renderOpen(
      seriesTableRow({ series: seriesActionsRow({ title: 'Gym' }), undoMergeId: 'merge-1' }),
    )
    expect(within(card()).getByRole('button', { name: 'Undo merge, Gym' })).toBeInTheDocument()
    cleanup()
    renderOpen(seriesTableRow({ undoMergeId: null }))
    expect(within(card()).queryByRole('button', { name: /Undo merge/ })).toBeNull()
  })

  it('says why "Undo merge" is gone once a change closed it, and says nothing otherwise', () => {
    renderOpen(seriesTableRow({ undoClosed: true }))
    expect(card()).toHaveTextContent(
      'This merge can no longer be undone: the series was changed since.',
    )
    expect(within(card()).queryByRole('button', { name: /Undo merge/ })).toBeNull()
    cleanup()
    renderOpen(seriesTableRow())
    expect(card()).not.toHaveTextContent('Undo merge')
  })

  it('leaves out "Next" when nothing is scheduled, and marks a fixed series', () => {
    renderCard(seriesTableRow({ nextStartIso: null, series: seriesActionsRow({ fixed: true }) }))
    expect(card()).not.toHaveTextContent('Next')
    expect(within(card()).getByRole('img', { name: 'Fixed' })).toBeInTheDocument()
  })

  it("says a tracked series' week on the line, with its bar and streak when opened", () => {
    renderCard(seriesTableRow({ completedThisWeek: 2, streak: 4 }))
    const tracking = card().querySelector('[data-part="tracking"]')!
    expect(tracking).toHaveTextContent('2 of 3 this week')
    expect(within(card()).queryByRole('progressbar')).toBeNull()
    cleanup()
    renderOpen(seriesTableRow({ completedThisWeek: 2, streak: 4 }))
    expect(
      within(card()).getByRole('progressbar', { name: 'Morning run: 2 of 3 sessions this week' }),
    ).toBeInTheDocument()
    expect(card()).toHaveTextContent('4-week streak')
  })

  it('counts sessions with no bar when there is no weekly target', () => {
    renderOpen(seriesTableRow({ series: seriesActionsRow({ weeklyTarget: null }) }))
    expect(card()).toHaveTextContent('2 done')
    expect(card()).not.toHaveTextContent('2 of')
    expect(within(card()).queryByRole('progressbar')).toBeNull()
  })

  it('says one week in the singular', () => {
    renderOpen(seriesTableRow({ streak: 1 }))
    expect(card()).toHaveTextContent('1-week streak')
  })

  it('reads "No streak yet" before the first week is met', () => {
    renderOpen(seriesTableRow({ streak: 0 }))
    expect(card()).toHaveTextContent('No streak yet')
    expect(card()).not.toHaveTextContent('0-week')
  })

  it('leaves the switch to say a series is untracked: no progress, no words', () => {
    renderOpen(seriesTableRow({ series: seriesActionsRow({ tracked: false }) }))
    expect(card()).not.toHaveTextContent('Not tracked')
    expect(card().querySelector('[data-part="tracking"]')).toHaveTextContent(/^$/)
    expect(within(card()).queryByRole('progressbar')).toBeNull()
    expect(screen.getByRole('switch', { name: 'Track Morning run' })).not.toBeChecked()
  })

  it('names the switch for its series, in a 44px target with no visible word', () => {
    renderCard(seriesTableRow())
    const target = screen.getByRole('switch', { name: 'Track Morning run' }).closest('label')
    expect(target).toHaveClass('min-h-11', 'min-w-11')
    expect(within(target!).getByText('Track Morning run')).toHaveClass('sr-only')
    expect(within(target!).queryByText('Track', { exact: true })).toBeNull()
  })

  it('tracks a series through updateSeries, flipping the switch and the progress at once', async () => {
    let resolve: (value: unknown) => void = () => undefined
    vi.mocked(updateSeries).mockReturnValue(new Promise((r) => (resolve = r)) as never)
    const user = userEvent.setup()
    renderCard(seriesTableRow({ series: seriesActionsRow({ tracked: false }) }))

    await user.click(screen.getByRole('switch', { name: 'Track Morning run' }))

    expect(updateSeries).toHaveBeenCalledWith({ id: 'ser-1', tracked: true })
    expect(screen.getByRole('switch', { name: 'Track Morning run' })).toBeChecked()
    expect(card()).toHaveTextContent('2 of 3')
    await act(async () => resolve({ data: {} }))
    expect(refreshMock).toHaveBeenCalled()
  })

  it('a refused change toasts and the switch goes back', async () => {
    vi.mocked(updateSeries).mockResolvedValue({ error: 'Rate limited' } as never)
    const user = userEvent.setup()
    renderCard(seriesTableRow())
    await user.click(screen.getByRole('switch', { name: 'Track Morning run' }))
    expect(toast.error).toHaveBeenCalledWith('Could not update tracking for Morning run')
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Track Morning run' })).toBeChecked(),
    )
  })

  it('a change from an older build shows only the update notice and the switch goes back', async () => {
    vi.mocked(updateSeries).mockRejectedValue(
      new UnrecognizedActionError('Server Action not found'),
    )
    const user = userEvent.setup()
    renderCard(seriesTableRow())
    await user.click(screen.getByRole('switch', { name: 'Track Morning run' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(toast.error).toHaveBeenCalledOnce()
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Track Morning run' })).toBeChecked(),
    )
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('an unanswered change says so, goes back, and catches the page up', async () => {
    catchUpMock.mockReset()
    vi.mocked(updateSeries).mockRejectedValue(new TypeError('Failed to fetch'))
    const user = userEvent.setup()
    renderCard(seriesTableRow())
    await user.click(screen.getByRole('switch', { name: 'Track Morning run' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(UNCONFIRMED_NOTICE, expect.anything()),
    )
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Track Morning run' })).toBeChecked(),
    )
    expect(catchUpMock).toHaveBeenCalledOnce()
  })

  it('edits and deletes through the shared series actions, with 44px buttons', async () => {
    const user = userEvent.setup()
    renderCard(seriesTableRow())
    const edit = screen.getByRole('button', { name: 'Edit series: Morning run' })
    const remove = screen.getByRole('button', { name: 'Delete series: Morning run' })
    expect(edit).toHaveClass('size-11')
    expect(remove).toHaveClass('size-11')
    await user.click(edit)
    expect(seriesActions.openEdit).toHaveBeenCalled()
    await user.click(remove)
    expect(seriesActions.openDelete).toHaveBeenCalled()
    expect(screen.getByTestId('series-dialogs')).toHaveAttribute('data-title', 'Morning run')
    expect(seriesActions.args[0]).toMatchObject({ use24h: false, shareDetailsByDefault: true })
  })

  it('edits the series the optimistic switch shows, so a save keeps the new tracking', async () => {
    let resolve: (value: unknown) => void = () => undefined
    vi.mocked(updateSeries).mockReturnValue(new Promise((r) => (resolve = r)) as never)
    const user = userEvent.setup()
    renderCard(seriesTableRow({ series: seriesActionsRow({ tracked: false }) }))
    await user.click(screen.getByRole('switch', { name: 'Track Morning run' }))
    expect(seriesActions.args.at(-1)).toMatchObject({ series: { tracked: true } })
    // Settle it: React holds every optimistic value until ALL transitions end.
    await act(async () => resolve({ data: {} }))
  })
})

describe('EventCard — a one-off event', () => {
  it('heads the card with the title and says its type and time', () => {
    renderCard(eventTableRow())
    expect(within(card()).getByRole('heading', { name: 'Dentist' })).toBeInTheDocument()
    expect(line()).toHaveTextContent('One-off')
    expect(line()).toHaveTextContent('Wed 3:00 PM')
    expect(card()).not.toHaveTextContent('Not tracked')
  })

  // Nothing opens behind a one-off, so the line is the only place its title has.
  it('wraps a long title in full instead of cutting it', () => {
    const title = 'A very long one-off title that cannot fit on one line of the list'
    renderCard(eventTableRow({ event: eventActionsRow({ title }) }))
    const heading = within(card()).getByRole('heading', { name: title })
    expect(heading).toHaveClass('wrap-anywhere', 'min-w-0')
    expect(heading).not.toHaveClass('truncate')
  })

  it('says when an event has no time, and badges a completed, fixed one', () => {
    renderCard(
      eventTableRow({
        event: eventActionsRow({ startAt: null, endAt: null, status: 'completed', fixed: true }),
      }),
    )
    expect(card()).toHaveTextContent('No time set')
    // The heading names the event alone; the badge and lock sit beside it.
    expect(within(card()).getByRole('heading')).toHaveAccessibleName('Dentist')
    expect(card()).toHaveTextContent('completed')
    expect(within(card()).getByRole('img', { name: 'Fixed' })).toBeInTheDocument()
  })

  it('dates an all-day event by its own first day, with no clock time', () => {
    renderCard(
      eventTableRow({
        // New York's 5 March, read in a zone west of it.
        event: eventActionsRow({
          startAt: '2026-03-05T05:00:00.000Z',
          endAt: '2026-03-06T04:59:00.000Z',
          allDay: true,
        }),
      }),
      'America/Chicago',
    )
    expect(within(line()).getByText('Mar 5, all day')).toHaveAttribute('title', 'Mar 5 · All day')
  })

  it('shows "Not done" for a tracked one-off still pending, and no streak', () => {
    const { container } = renderCard(eventTableRow({ tracked: true }))
    expect(container).toHaveTextContent('Not done')
    expect(container).not.toHaveTextContent('streak')
  })

  it('shows "Done" for a tracked one-off that is completed', () => {
    renderCard(eventTableRow({ tracked: true, event: eventActionsRow({ status: 'completed' }) }))
    expect(card()).toHaveTextContent(/Done/)
    expect(card()).not.toHaveTextContent('Not done')
  })

  it('tracks a one-off through updateEvent', async () => {
    const user = userEvent.setup()
    renderCard(eventTableRow())
    await user.click(screen.getByRole('switch', { name: 'Track Dentist' }))
    expect(updateEvent).toHaveBeenCalledWith({ id: 'evt-1', tracked: true })
    expect(refreshMock).toHaveBeenCalled()
  })

  it('a refused one-off change toasts and goes back', async () => {
    vi.mocked(updateEvent).mockResolvedValue({ error: 'Not found' } as never)
    const user = userEvent.setup()
    renderCard(eventTableRow({ tracked: true }))
    await user.click(screen.getByRole('switch', { name: 'Track Dentist' }))
    expect(updateEvent).toHaveBeenCalledWith({ id: 'evt-1', tracked: false })
    expect(toast.error).toHaveBeenCalledWith('Could not update tracking for Dentist')
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Track Dentist' })).toBeChecked())
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('a one-off change from an older build shows only the update notice', async () => {
    vi.mocked(updateEvent).mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    const user = userEvent.setup()
    renderCard(eventTableRow({ tracked: true }))
    await user.click(screen.getByRole('switch', { name: 'Track Dentist' }))
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
    )
    expect(toast.error).toHaveBeenCalledOnce()
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Track Dentist' })).toBeChecked())
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('completes, edits and deletes through the shared event actions, with 44px buttons', async () => {
    const user = userEvent.setup()
    renderCard(eventTableRow())
    for (const name of ['Mark complete: Dentist', 'Edit event: Dentist', 'Delete event: Dentist']) {
      expect(screen.getByRole('button', { name })).toHaveClass('size-11')
    }
    await user.click(screen.getByRole('button', { name: 'Mark complete: Dentist' }))
    expect(eventActions.handleComplete).toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Edit event: Dentist' }))
    expect(eventActions.openEdit).toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Delete event: Dentist' }))
    expect(eventActions.openDelete).toHaveBeenCalled()
    expect(screen.getByTestId('event-dialogs')).toHaveAttribute('data-title', 'Dentist')
  })

  it('holds the complete button while a change is saving', () => {
    eventActions.isPending = true
    eventActions.completeLabel = 'Mark pending'
    renderCard(eventTableRow())
    const button = screen.getByRole('button', { name: 'Mark pending: Dentist' })
    // Not `disabled`, which would drop the focus of whoever pressed it.
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toBeEnabled()
  })

  it('holds the delete button while a delete is in flight (#258)', () => {
    eventActions.isPending = true
    renderCard(eventTableRow())
    const button = screen.getByRole('button', { name: 'Delete event: Dentist' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toBeEnabled()
  })

  it('holds a series delete button while a delete is in flight (#258)', () => {
    seriesActions.isPending = true
    renderCard(seriesTableRow())
    const button = screen.getByRole('button', { name: 'Delete series: Morning run' })
    expect(button).toHaveAttribute('aria-disabled', 'true')
    expect(button).toBeEnabled()
  })
})

describe('EventCard — one entry at every width (#802)', () => {
  it('titles the entry with an h3, under its group heading', () => {
    renderCard(seriesTableRow())
    expect(within(card()).getByRole('heading', { level: 3, name: 'Morning run' })).toBeVisible()
  })

  it('renders each entry once: one switch and one set of actions, no second layout', () => {
    renderCard(eventTableRow())
    expect(screen.getAllByRole('switch')).toHaveLength(1)
    expect(screen.getAllByRole('button', { name: 'Edit event: Dentist' })).toHaveLength(1)
  })

  it('fills the progress track with a step that shows on a card in both themes', () => {
    renderOpen(seriesTableRow())
    expect(screen.getByRole('progressbar')).toHaveClass('bg-border')
  })

  it.each([
    ['a series', seriesTableRow()],
    ['a one-off', eventTableRow()],
  ])('lays %s out as one line from xl: title, timing, progress, switch, actions', (_, row) => {
    renderCard(row)
    expect(card()).toHaveClass('grid', 'items-center', 'xl:py-0')
    const title = within(card()).getByRole('heading').closest('[data-part]')
    const timing = card().querySelector('[data-part="meta"]')
    const progress = card().querySelector('[data-part="tracking"]')
    const toggle = screen.getByRole('switch').closest('[data-part]')
    const actions = card().querySelector('[data-part="actions"]')
    expect(title).toHaveClass('xl:col-start-2', 'row-start-1')
    expect(timing).toHaveClass('xl:col-start-3', 'xl:row-start-1')
    expect(progress).toHaveClass('xl:col-start-4', 'xl:row-start-1')
    expect(toggle).toHaveClass('xl:col-start-5', 'row-start-1')
    // A fixed actions column, so two and three buttons line up across rows.
    expect(actions).toHaveClass('xl:col-start-6', 'xl:row-start-1', 'xl:w-44')
    // Below xl the timing and progress share the second line, under the name.
    expect(timing!.parentElement).toHaveClass('row-start-2', 'xl:contents')
  })
})

describe('EventCard — fitting a phone', () => {
  it.each([
    ['a series', seriesTableRow(), 'cuts', 'truncate'],
    ['a one-off', eventTableRow({ tracked: true }), 'wraps', 'wrap-anywhere'],
  ])('sizes %s in rem tokens, never fixed px, and %s a long title', (_, row, __, fit) => {
    const { container } = renderCard(row)
    expect(container.innerHTML).not.toMatch(/\[\d+px\]/)
    const title = within(card()).getByRole('heading')
    expect(title).toHaveClass('min-w-0', fit)
  })

  it('keeps the switch and every action from shrinking off the card', () => {
    renderCard(eventTableRow())
    expect(screen.getByRole('switch', { name: 'Track Dentist' }).closest('label')).toHaveClass(
      'shrink-0',
    )
    const actions = screen.getByRole('button', { name: 'Edit event: Dentist' }).parentElement
    expect(actions).toHaveClass('shrink-0')
  })

  it.each([
    ['a series', seriesTableRow()],
    ['a one-off', eventTableRow({ tracked: true })],
  ])('has no axe violations for %s', async (_, row) => {
    const { container } = renderOpen(row)
    expect(await axe(container)).toHaveNoViolations()
  })
})

// #208: the times are the viewer's zone, never the runtime's, so the server
// render and the browser's hydration print the same string.
describe('EventCard — times in the viewer zone', () => {
  const ORIGINAL_TZ = process.env.TZ
  const TOKYO = 'Asia/Tokyo'

  afterEach(() => {
    if (ORIGINAL_TZ === undefined) delete process.env.TZ
    else process.env.TZ = ORIGINAL_TZ
  })

  function serverHtml(row: EventsListRowData): string {
    return renderToString(
      <ul>
        <EventCard row={row} use24h={false} shareDetailsByDefault timeZone={TOKYO} />
      </ul>,
    )
  }

  function clientText(row: EventsListRowData): string {
    render(
      <ul>
        <EventCard row={row} use24h={false} shareDetailsByDefault timeZone={TOKYO} />
      </ul>,
    )
    return card().textContent ?? ''
  }

  it("prints a one-off's start in the viewer zone on the server and the client alike", () => {
    // 15:00Z on Dec 9 is midnight Dec 10 in Tokyo.
    process.env.TZ = 'America/Los_Angeles'
    const server = serverHtml(eventTableRow())
    process.env.TZ = 'Asia/Kolkata'
    const client = clientText(eventTableRow())
    expect(server).toContain('Thu 12:00 AM')
    expect(client).toContain('Thu 12:00 AM')
    expect(server).toContain('title="Dec 10, 12:00 AM"')
  })

  it("prints a series' next start in the viewer zone on the server and the client alike", () => {
    // 07:00Z on Dec 9 is 4:00 PM in Tokyo.
    process.env.TZ = 'America/Los_Angeles'
    const server = serverHtml(seriesTableRow())
    process.env.TZ = 'Asia/Kolkata'
    const client = clientText(seriesTableRow())
    expect(server).toContain('Next Wed 4:00 PM')
    expect(client).toContain('Next Wed 4:00 PM')
  })

  it('prints 24-hour times in the viewer zone too', () => {
    render(
      <ul>
        <EventCard row={eventTableRow()} use24h shareDetailsByDefault timeZone={TOKYO} />
      </ul>,
    )
    expect(within(line()).getByText('Thu 00:00')).toHaveAttribute('title', 'Dec 10, 00:00')
  })

  it('names the year of a start in another year, as the viewer’s zone counts it', () => {
    // 15:00Z on Dec 31 is already Jan 1, 2027 in Tokyo; 14:59Z is still 2026.
    const row = (start: string): React.JSX.Element => (
      <ul>
        <EventCard
          row={eventTableRow({ event: eventActionsRow({ startAt: start }) })}
          use24h
          shareDetailsByDefault
          timeZone={TOKYO}
        />
      </ul>
    )
    const { rerender } = render(row('2026-12-31T15:00:00.000Z'))
    // The full start, on hover, names it; the short one only when the month could mislead.
    const full = (title: string): HTMLElement => within(line()).getByTitle(title)
    expect(full('Jan 1, 2027, 00:00')).toHaveTextContent('Jan 1, 00:00')
    rerender(row('2026-12-31T14:59:00.000Z'))
    expect(full('Dec 31, 23:59')).toHaveTextContent('Dec 31, 23:59')
    rerender(row('2025-03-05T04:30:00.000Z'))
    expect(full('Mar 5, 2025, 13:30')).toHaveTextContent('Mar 5, 2025, 13:30')
  })
})

// The weekday a next start is named by is the viewer's, however late in their day it is.
describe('EventCard — the short start in the viewer zone', () => {
  it.each([
    // Saturday 11:30 PM in Los Angeles is already Sunday in UTC.
    ['America/Los_Angeles', '2027-01-03T07:30:00.000Z', 'Next Sat 11:30 PM'],
    // Sunday 12:30 AM in Tokyo is still Saturday in UTC.
    ['Asia/Tokyo', '2027-01-02T15:30:00.000Z', 'Next Sun 12:30 AM'],
    // Six days on, late in the evening: still named by its weekday.
    ['America/Los_Angeles', '2027-01-07T07:30:00.000Z', 'Next Wed 11:30 PM'],
    // Seven days on: a date, or it would read as today's weekday.
    ['America/Los_Angeles', '2027-01-08T07:30:00.000Z', 'Next Jan 7, 11:30 PM'],
  ])('in %s names %s as "%s"', (timeZone, nextStartIso, short) => {
    // Thursday, December 31, 2026 in both zones.
    vi.setSystemTime(new Date('2026-12-31T12:00:00.000Z'))
    renderCard(seriesTableRow({ nextStartIso }), timeZone)
    expect(within(line()).getByText(short)).toBeInTheDocument()
  })

  it.each([
    // Now is Monday, December 7, 2026.
    ['2026-12-11T15:00:00.000Z', 'Fri 3:00 PM', 'Dec 11, 3:00 PM'],
    ['2027-01-12T15:00:00.000Z', 'Jan 12, 3:00 PM', 'Jan 12, 2027, 3:00 PM'],
    ['2027-12-12T15:00:00.000Z', 'Dec 12, 2027, 3:00 PM', 'Dec 12, 2027, 3:00 PM'],
    // Already past: a weekday would read as the coming one.
    ['2026-12-04T15:00:00.000Z', 'Dec 4, 3:00 PM', 'Dec 4, 3:00 PM'],
    ['2025-03-05T15:00:00.000Z', 'Mar 5, 2025, 3:00 PM', 'Mar 5, 2025, 3:00 PM'],
  ])('shortens a one-off at %s to "%s", in full on hover', (startAt, short, full) => {
    renderCard(eventTableRow({ event: eventActionsRow({ startAt, endAt: null }) }))
    expect(within(line()).getByText(short)).toHaveAttribute('title', full)
  })

  // Now is Monday, December 7, 2026, at noon.
  it.each([
    ['2026-12-07T09:00:00.000Z', 'Dec 7, 9:00 AM'],
    ['2026-12-07T12:00:00.000Z', 'Mon 12:00 PM'],
    ['2026-12-07T15:00:00.000Z', 'Mon 3:00 PM'],
  ])('gives a one-off begun earlier today its date: %s reads "%s"', (startAt, short) => {
    renderCard(eventTableRow({ event: eventActionsRow({ startAt, endAt: null }) }))
    expect(within(line()).getByText(short)).toBeInTheDocument()
  })

  it.each([
    ['2026-12-07', 'Mon, all day'],
    ['2026-12-06', 'Dec 6, all day'],
  ])('names an all-day one-off on %s as "%s"', (day, short) => {
    renderCard(
      eventTableRow({
        event: eventActionsRow({
          startAt: `${day}T00:00:00.000Z`,
          endAt: `${day}T23:59:00.000Z`,
          allDay: true,
        }),
      }),
    )
    expect(within(line()).getByText(short)).toBeInTheDocument()
  })

  it('shortens an all-day one-off to its day, and says all day', () => {
    renderCard(
      eventTableRow({
        event: eventActionsRow({
          startAt: '2026-12-11T00:00:00.000Z',
          endAt: '2026-12-11T23:59:00.000Z',
          allDay: true,
        }),
      }),
    )
    expect(within(line()).getByText('Fri, all day')).toHaveAttribute('title', 'Dec 11 · All day')
  })
})
