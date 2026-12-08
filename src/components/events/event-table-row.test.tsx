import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { toast } from '@/lib/ui'
import { updateEvent } from '@/server/actions/events'
import { updateSeries } from '@/server/actions/series'
import {
  eventActionsRow,
  eventTableRow,
  seriesActionsRow,
  seriesTableRow,
} from '../../../tests/mocks/events-table-fixtures'
import type { EventsTableRowData } from './event-table-rows'
import { EventTableRow } from './event-table-row'

const refreshMock = vi.fn()
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: refreshMock }) }))

vi.mock('@/server/actions/series', () => ({ updateSeries: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ updateEvent: vi.fn() }))

vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: vi.fn() },
}))

// The edit/delete/complete wiring is the shared hooks' (tested on their own);
// here the row only has to call them and mount their dialogs.
const seriesActions = vi.hoisted(() => ({
  openEdit: vi.fn(),
  openDelete: vi.fn(),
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
      isPending: false,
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

function renderRow(row: EventsTableRowData): void {
  render(
    <table>
      <tbody>
        <EventTableRow row={row} use24h={false} shareDetailsByDefault />
      </tbody>
    </table>,
  )
}

function cell(column: number): HTMLElement {
  return screen.getAllByRole('cell')[column]!
}

const TITLE = 0
const TYPE = 1
const WHEN = 2
const PROGRESS = 3

beforeEach(() => {
  vi.clearAllMocks()
  seriesActions.args = []
  eventActions.completeLabel = 'Mark complete'
  eventActions.isPending = false
  vi.mocked(updateSeries).mockResolvedValue({ data: {} } as never)
  vi.mocked(updateEvent).mockResolvedValue({ data: {} } as never)
})

describe('EventTableRow — a series', () => {
  it('names the series, its type, its pattern and its next start', () => {
    renderRow(seriesTableRow())
    expect(cell(TITLE)).toHaveTextContent('Morning run')
    expect(cell(TYPE)).toHaveTextContent('Repeating')
    expect(cell(WHEN)).toHaveTextContent(/Mon\/Wed\/Fri/)
    expect(cell(WHEN)).toHaveTextContent(/Next Dec 9/)
  })

  it('names the goals the series works toward under its title, each a link to the goal', () => {
    renderRow(
      seriesTableRow({
        goals: [
          { id: 'goal-1', title: 'Run a marathon' },
          { id: 'goal-2', title: 'Lose weight' },
        ],
      }),
    )
    expect(cell(TITLE)).toHaveTextContent(/for: Run a marathon, Lose weight/)
    expect(within(cell(TITLE)).getByRole('link', { name: 'Run a marathon' })).toHaveAttribute(
      'href',
      '/goals/goal-1',
    )
    expect(within(cell(TITLE)).getByRole('link', { name: 'Lose weight' })).toHaveAttribute(
      'href',
      '/goals/goal-2',
    )
  })

  it('shows no "for:" line for a series linked to no goal', () => {
    renderRow(seriesTableRow({ goals: [] }))
    expect(cell(TITLE)).not.toHaveTextContent('for:')
    expect(within(cell(TITLE)).queryByRole('link')).toBeNull()
  })

  it('leaves out "Next" when nothing is scheduled, and marks a fixed series', () => {
    renderRow(seriesTableRow({ nextStartIso: null, series: seriesActionsRow({ fixed: true }) }))
    expect(cell(WHEN)).not.toHaveTextContent('Next')
    expect(within(cell(TITLE)).getByRole('img', { name: 'Fixed' })).toBeInTheDocument()
  })

  it("shows a tracked series' fit, a named progress bar and its streak", () => {
    renderRow(seriesTableRow({ completedThisWeek: 2, streak: 4 }))
    expect(cell(PROGRESS)).toHaveTextContent('2 of 3')
    const bar = within(cell(PROGRESS)).getByRole('progressbar', {
      name: 'Morning run: 2 of 3 sessions this week',
    })
    expect(bar).toBeInTheDocument()
    expect(cell(PROGRESS)).toHaveTextContent('4-week streak')
  })

  it('counts sessions with no bar when there is no weekly target', () => {
    renderRow(seriesTableRow({ series: seriesActionsRow({ weeklyTarget: null }) }))
    expect(cell(PROGRESS)).toHaveTextContent('2 done')
    expect(within(cell(PROGRESS)).queryByRole('progressbar')).toBeNull()
  })

  it('says one week in the singular, and no streak yet at zero', () => {
    renderRow(seriesTableRow({ streak: 1 }))
    expect(cell(PROGRESS)).toHaveTextContent('1-week streak')
  })

  it('reads "No streak yet" before the first week is met', () => {
    renderRow(seriesTableRow({ streak: 0 }))
    expect(cell(PROGRESS)).toHaveTextContent('No streak yet')
  })

  it('shows no progress for an untracked series', () => {
    renderRow(seriesTableRow({ series: seriesActionsRow({ tracked: false }) }))
    expect(cell(PROGRESS)).toHaveTextContent('Not tracked')
    expect(screen.getByRole('switch', { name: 'Track Morning run' })).not.toBeChecked()
  })

  it('tracks a series through updateSeries, flipping the switch and the progress at once', async () => {
    let resolve: (value: unknown) => void = () => undefined
    vi.mocked(updateSeries).mockReturnValue(new Promise((r) => (resolve = r)) as never)
    const user = userEvent.setup()
    renderRow(seriesTableRow({ series: seriesActionsRow({ tracked: false }) }))

    await user.click(screen.getByRole('switch', { name: 'Track Morning run' }))

    expect(updateSeries).toHaveBeenCalledWith({ id: 'ser-1', tracked: true })
    expect(screen.getByRole('switch', { name: 'Track Morning run' })).toBeChecked()
    expect(cell(PROGRESS)).toHaveTextContent('2 of 3')
    await act(async () => resolve({ data: {} }))
    expect(refreshMock).toHaveBeenCalled()
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('a refused change toasts and the switch goes back', async () => {
    vi.mocked(updateSeries).mockResolvedValue({ error: 'Rate limited' } as never)
    const user = userEvent.setup()
    renderRow(seriesTableRow())

    await user.click(screen.getByRole('switch', { name: 'Track Morning run' }))

    expect(updateSeries).toHaveBeenCalledWith({ id: 'ser-1', tracked: false })
    expect(toast.error).toHaveBeenCalledWith('Could not update tracking for Morning run')
    await waitFor(() =>
      expect(screen.getByRole('switch', { name: 'Track Morning run' })).toBeChecked(),
    )
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('gives the switch a 44px target', () => {
    renderRow(seriesTableRow())
    const target = screen.getByRole('switch', { name: 'Track Morning run' }).closest('label')
    expect(target).toHaveClass('size-11')
  })

  it('edits and deletes through the shared series actions, whose dialogs it mounts', async () => {
    const user = userEvent.setup()
    renderRow(seriesTableRow())
    await user.click(screen.getByRole('button', { name: 'Edit series: Morning run' }))
    expect(seriesActions.openEdit).toHaveBeenCalled()
    await user.click(screen.getByRole('button', { name: 'Delete series: Morning run' }))
    expect(seriesActions.openDelete).toHaveBeenCalled()
    expect(screen.getByTestId('series-dialogs')).toHaveAttribute('data-title', 'Morning run')
    expect(seriesActions.args[0]).toMatchObject({ use24h: false, shareDetailsByDefault: true })
  })

  it('edits the series the optimistic switch shows, so a save keeps the new tracking', async () => {
    let resolve: (value: unknown) => void = () => undefined
    vi.mocked(updateSeries).mockReturnValue(new Promise((r) => (resolve = r)) as never)
    const user = userEvent.setup()
    renderRow(seriesTableRow({ series: seriesActionsRow({ tracked: false }) }))
    await user.click(screen.getByRole('switch', { name: 'Track Morning run' }))
    expect(seriesActions.args.at(-1)).toMatchObject({ series: { tracked: true } })
    // Settle it: React holds every optimistic value until ALL transitions end.
    await act(async () => resolve({ data: {} }))
  })
})

describe('EventTableRow — a one-off event', () => {
  it('names the event, its type and its time', () => {
    renderRow(eventTableRow())
    expect(cell(TITLE)).toHaveTextContent('Dentist')
    expect(cell(TYPE)).toHaveTextContent('One-off')
    expect(cell(WHEN)).toHaveTextContent(/Dec 9/)
  })

  it('says when an event has no time, and badges a completed one', () => {
    renderRow(
      eventTableRow({
        event: eventActionsRow({ startAt: null, endAt: null, status: 'completed', fixed: true }),
      }),
    )
    expect(cell(WHEN)).toHaveTextContent('No time set')
    expect(cell(TITLE)).toHaveTextContent('completed')
    expect(within(cell(TITLE)).getByRole('img', { name: 'Fixed' })).toBeInTheDocument()
  })

  it('shows "Not done" for a tracked one-off still pending, and no streak', () => {
    renderRow(eventTableRow({ tracked: true }))
    expect(cell(PROGRESS)).toHaveTextContent('Not done')
    expect(cell(PROGRESS)).not.toHaveTextContent('streak')
  })

  it('shows "Done" for a tracked one-off that is completed', () => {
    renderRow(eventTableRow({ tracked: true, event: eventActionsRow({ status: 'completed' }) }))
    expect(cell(PROGRESS)).toHaveTextContent('Done')
  })

  it('shows "Not tracked" for an untracked one-off', () => {
    renderRow(eventTableRow())
    expect(cell(PROGRESS)).toHaveTextContent('Not tracked')
  })

  it('tracks a one-off through updateEvent', async () => {
    const user = userEvent.setup()
    renderRow(eventTableRow())
    await user.click(screen.getByRole('switch', { name: 'Track Dentist' }))
    expect(updateEvent).toHaveBeenCalledWith({ id: 'evt-1', tracked: true })
    expect(refreshMock).toHaveBeenCalled()
  })

  it('a refused one-off change toasts and goes back', async () => {
    vi.mocked(updateEvent).mockResolvedValue({ error: 'Not found' } as never)
    const user = userEvent.setup()
    renderRow(eventTableRow({ tracked: true }))
    await user.click(screen.getByRole('switch', { name: 'Track Dentist' }))
    expect(toast.error).toHaveBeenCalledWith('Could not update tracking for Dentist')
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Track Dentist' })).toBeChecked())
  })

  it('completes, edits and deletes through the shared event actions', async () => {
    const user = userEvent.setup()
    renderRow(eventTableRow())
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
    renderRow(eventTableRow())
    expect(screen.getByRole('button', { name: 'Mark pending: Dentist' })).toBeDisabled()
  })
})
