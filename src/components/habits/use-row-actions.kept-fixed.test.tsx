import * as React from 'react'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { axe } from 'jest-axe'
import { deleteSeries } from '@/server/actions/series'
import { useSeriesActions, type SeriesActionsRow } from './use-row-actions'

// Issue #285: a series rule change or "delete future" keeps the occurrences a
// person fixed on their own, and the series dialogs say so in one line. These
// tests run the REAL delete dialog; the server actions, the router, the client
// error sender and the edit form are replaced.

const ONE = '1 occurrence is kept.'
const TWO = '2 occurrences are kept.'
const SERIES_ID = '7d0d3a5e-6f0b-4d3c-9d55-0c5f3b2a1e10'

const countMock = vi.fn()
const sendClientErrorMock = vi.fn()

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: vi.fn() }),
}))

vi.mock('@/server/actions/events', () => ({
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
}))

// Asked when a series' delete question opens: nothing was added in these cases.
vi.mock('@/server/actions/series-added', () => ({
  countAddedEvents: () => Promise.resolve({ data: { count: 0, deletable: 0, kept: [] } }),
}))
vi.mock('@/server/actions/series', () => ({
  updateSeries: vi.fn(),
  deleteSeries: vi.fn().mockResolvedValue({ data: { success: true } }),
  countKeptFixedOccurrences: (input: unknown) => countMock(input),
}))

vi.mock('@/lib/client-error', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-error')>()),
  sendClientError: (report: unknown) => sendClientErrorMock(report),
}))

vi.mock('@/components/forms/event-form-dialog', () => ({
  // Surfaces the data prop as text, and closes like the real dialog's Cancel.
  EventFormDialog: ({
    keptFixedCount,
    onOpenChange,
  }: {
    keptFixedCount?: number
    onOpenChange: (open: boolean) => void
  }) => (
    <div role="dialog" aria-label="event-form">
      <span data-testid="evt-kept-fixed">{String(keptFixedCount)}</span>
      <button type="button" onClick={() => onOpenChange(false)}>
        close-form
      </button>
    </div>
  ),
}))

function makeSeries(over: Partial<SeriesActionsRow> = {}): SeriesActionsRow {
  return {
    id: SERIES_ID,
    title: 'Run',
    description: null,
    location: null,
    color: null,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    weeklyTarget: null,
    fixed: false,
    freq: 'weekly',
    weekdays: [1, 3],
    dayOfMonth: null,
    nthOrdinal: null,
    nthWeekday: null,
    month: null,
    startMinutes: 540,
    durationMin: 30,
    until: null,
    details: [],
    remindMinutesBefore: null,
    imported: false,
    usesGear: false,
    updatedAt: '2026-01-05T12:00:00.000Z',
    dayVariants: [],
    slots: [],
    ...over,
  }
}

function Harness(props: {
  readonly series: SeriesActionsRow
  readonly initialEditOpen?: boolean
}): React.JSX.Element {
  const { openEdit, openDelete, dialogs } = useSeriesActions(props)
  return (
    <main>
      <button type="button" onClick={openEdit}>
        edit-series
      </button>
      <button type="button" onClick={openDelete}>
        delete-series
      </button>
      {dialogs}
    </main>
  )
}

function kept(count: number): { readonly data: { readonly count: number } } {
  return { data: { count } }
}

async function openDelete(user: ReturnType<typeof userEvent.setup>): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: 'delete-series' }))
  return screen.findByRole('alertdialog', { name: 'Delete this series?' })
}

beforeEach(() => {
  countMock.mockReset().mockResolvedValue(kept(0))
  sendClientErrorMock.mockReset()
})

afterEach(() => {
  document.documentElement.className = ''
  cleanup()
})

describe('useSeriesActions: the delete dialog says what is kept (issue #285)', () => {
  it('asks for nothing until a dialog opens', () => {
    render(<Harness series={makeSeries()} />)
    expect(countMock).not.toHaveBeenCalled()
  })

  it('counts this series when the dialog opens and shows the plural line', async () => {
    countMock.mockResolvedValue(kept(2))
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    const dialog = await openDelete(user)

    expect(await within(dialog).findByText(TWO)).toBeInTheDocument()
    expect(countMock).toHaveBeenCalledTimes(1)
    expect(countMock).toHaveBeenCalledWith({ id: SERIES_ID, kind: 'delete' })
  })

  it('shows the singular line for one kept occurrence', async () => {
    countMock.mockResolvedValue(kept(1))
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    const dialog = await openDelete(user)

    expect(await within(dialog).findByText(ONE)).toBeInTheDocument()
  })

  it('puts the line in a polite status region inside the description', async () => {
    countMock.mockResolvedValue(kept(2))
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    const dialog = await openDelete(user)

    const line = await within(dialog).findByText(TWO)
    const region = within(dialog).getByRole('status')
    expect(region).toContainElement(line)
    const description = document.getElementById(dialog.getAttribute('aria-describedby')!)
    expect(description).toContainElement(region)
    expect(description).toHaveTextContent('Past and completed events are always kept.')
  })

  it('shows no line when nothing is kept', async () => {
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    const dialog = await openDelete(user)

    await waitFor(() => expect(countMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(within(dialog).getByRole('status')).toBeEmptyDOMElement())
    expect(within(dialog).queryByText(/fixed occurrence/)).not.toBeInTheDocument()
  })

  it('shows no line while the count is loading, then fills the same region', async () => {
    let land: (value: unknown) => void = () => undefined
    countMock.mockReturnValue(
      new Promise((resolve) => {
        land = resolve
      }),
    )
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    const dialog = await openDelete(user)

    const region = within(dialog).getByRole('status')
    expect(region).toBeEmptyDOMElement()
    expect(within(dialog).getByRole('button', { name: 'Delete future events too' })).toBeEnabled()

    land(kept(2))
    expect(await within(dialog).findByText(TWO)).toBeInTheDocument()
    expect(within(dialog).getByRole('status')).toBe(region)
  })

  it('shows no line, reports once and keeps both choices when the count call throws', async () => {
    const failure = new Error('count call threw')
    countMock.mockRejectedValue(failure)
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    const dialog = await openDelete(user)

    await waitFor(() => expect(sendClientErrorMock).toHaveBeenCalledTimes(1))
    expect(sendClientErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: 'count call threw' }),
    )
    expect(within(dialog).queryByText(/fixed occurrence/)).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Keep events' })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: 'Delete future events too' })).toBeEnabled()
  })

  // #291: an `{ error }` answer is the action refusing (signed out, rate
  // limited, an id it does not accept), an outcome it already answered for.
  // Only a call that throws is a fault worth a client error report.
  it('shows no line and reports nothing when the count call answers with an error', async () => {
    countMock.mockResolvedValue({ error: 'Too many requests' })
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    const dialog = await openDelete(user)

    await waitFor(() => expect(countMock).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sendClientErrorMock).not.toHaveBeenCalled()
    expect(within(dialog).queryByText(/fixed occurrence/)).not.toBeInTheDocument()
    expect(within(dialog).getByRole('button', { name: 'Keep events' })).toBeEnabled()
    expect(within(dialog).getByRole('button', { name: 'Delete future events too' })).toBeEnabled()
  })

  it('reports nothing when the delete itself is refused', async () => {
    countMock.mockResolvedValue(kept(1))
    vi.mocked(deleteSeries).mockResolvedValueOnce({ error: 'This series is fixed' })
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    const dialog = await openDelete(user)

    await user.click(within(dialog).getByRole('button', { name: 'Delete future events too' }))

    await waitFor(() => expect(deleteSeries).toHaveBeenCalledTimes(1))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(sendClientErrorMock).not.toHaveBeenCalled()
  })

  it('counts again on a reopen and never shows the last answer while it loads', async () => {
    countMock.mockResolvedValueOnce(kept(2))
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    const first = await openDelete(user)
    expect(await within(first).findByText(TWO)).toBeInTheDocument()

    await user.click(within(first).getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())

    countMock.mockReturnValue(new Promise(() => undefined))
    const second = await openDelete(user)
    expect(countMock).toHaveBeenCalledTimes(2)
    expect(within(second).queryByText(/fixed occurrence/)).not.toBeInTheDocument()
  })

  it('keeps the "This series is fixed." line, with no kept line, on a fixed series', async () => {
    // The server counts zero for a series that is fixed itself.
    const user = userEvent.setup()
    render(<Harness series={makeSeries({ fixed: true })} />)
    const dialog = await openDelete(user)

    expect(within(dialog).getByText('This series is fixed.')).toBeInTheDocument()
    await waitFor(() => expect(countMock).toHaveBeenCalledTimes(1))
    expect(within(dialog).queryByText(/fixed occurrence/)).not.toBeInTheDocument()
  })

  it('has no violations in either theme with the line shown', async () => {
    countMock.mockResolvedValue(kept(2))
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    const dialog = await openDelete(user)
    await within(dialog).findByText(TWO)

    // Radix's focus-guard sentinels are aria-hidden + tabindex=0 by design.
    const options = { rules: { 'aria-hidden-focus': { enabled: false } } }
    for (const theme of ['dark', 'light'] as const) {
      document.documentElement.className = theme
      expect(await axe(document.body, options)).toHaveNoViolations()
    }
  })
})

describe('useSeriesActions: the edit form gets the kept count (issue #285)', () => {
  it('passes the count to the edit form once it lands', async () => {
    countMock.mockResolvedValue(kept(2))
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))

    await waitFor(() => expect(screen.getByTestId('evt-kept-fixed')).toHaveTextContent('2'))
    expect(countMock).toHaveBeenCalledTimes(1)
    expect(countMock).toHaveBeenCalledWith({ id: SERIES_ID, kind: 'edit' })
  })

  it('passes zero while the count is loading', async () => {
    countMock.mockReturnValue(new Promise(() => undefined))
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))

    expect(screen.getByTestId('evt-kept-fixed')).toHaveTextContent('0')
  })

  it('counts on mount when the edit form opens from a deep link', async () => {
    countMock.mockResolvedValue(kept(1))
    render(<Harness series={makeSeries()} initialEditOpen />)

    await waitFor(() => expect(screen.getByTestId('evt-kept-fixed')).toHaveTextContent('1'))
    expect(countMock).toHaveBeenCalledTimes(1)
  })

  it('passes zero and reports when the count call throws', async () => {
    countMock.mockRejectedValue(new Error('edit count call threw'))
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))

    await waitFor(() => expect(sendClientErrorMock).toHaveBeenCalledTimes(1))
    expect(screen.getByTestId('evt-kept-fixed')).toHaveTextContent('0')
  })

  it('drops an answer that lands after the form closed', async () => {
    let land: (value: unknown) => void = () => undefined
    countMock.mockReturnValueOnce(
      new Promise((resolve) => {
        land = resolve
      }),
    )
    const user = userEvent.setup()
    render(<Harness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    await user.click(screen.getByRole('button', { name: 'close-form' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    countMock.mockReturnValue(new Promise(() => undefined))
    await user.click(screen.getByRole('button', { name: 'edit-series' }))
    land(kept(2))
    await Promise.resolve()

    expect(screen.getByTestId('evt-kept-fixed')).toHaveTextContent('0')
  })
})
