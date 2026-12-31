import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventActionsRow, seriesActionsRow } from '../../../tests/mocks/events-table-fixtures'
import { UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import { useEventActions, useSeriesActions } from './use-row-actions'

// A save or delete whose answer never comes (the connection dropped): the person
// is told, and an open editor stays with what they typed.

const actions = vi.hoisted(() => ({
  updateEvent: vi.fn(),
  deleteEvent: vi.fn(),
  updateSeries: vi.fn(),
  deleteSeries: vi.fn(),
}))
const toastErrorMock = vi.hoisted(() => vi.fn())
const refreshMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/lib/ui', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/ui')>()
  return { ...actual, toast: { ...actual.toast, error: toastErrorMock } }
})
vi.mock('@/lib/client-error', () => ({ reportBoundaryError: vi.fn(), sendClientError: vi.fn() }))
vi.mock('@/server/actions/events', () => ({
  updateEvent: actions.updateEvent,
  deleteEvent: actions.deleteEvent,
}))
vi.mock('@/server/actions/series', () => ({
  updateSeries: actions.updateSeries,
  deleteSeries: actions.deleteSeries,
  countKeptFixedOccurrences: vi.fn().mockResolvedValue({ data: { count: 0 } }),
}))
vi.mock('@/server/actions/series-added', () => ({
  countAddedEvents: () => Promise.resolve({ data: { count: 0, deletable: 0, kept: [] } }),
}))

beforeEach(() => {
  for (const action of Object.values(actions)) {
    action.mockReset().mockRejectedValue(new TypeError('Failed to fetch'))
  }
  toastErrorMock.mockReset()
  refreshMock.mockReset()
  // The server answers the reachability check, so the page is read again.
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

function EventHarness(): React.JSX.Element {
  const { handleComplete, openEdit, openDelete, dialogs } = useEventActions({
    event: eventActionsRow({ title: 'Dentist' }),
    tracked: false,
  })
  return (
    <>
      <button type="button" onClick={handleComplete}>
        complete
      </button>
      <button type="button" onClick={openEdit}>
        edit
      </button>
      <button type="button" onClick={openDelete}>
        delete
      </button>
      {dialogs}
    </>
  )
}

function SeriesHarness(): React.JSX.Element {
  const { openEdit, openDelete, dialogs } = useSeriesActions({
    series: seriesActionsRow({ title: 'Run' }),
  })
  return (
    <>
      <button type="button" onClick={openEdit}>
        edit
      </button>
      <button type="button" onClick={openDelete}>
        delete
      </button>
      {dialogs}
    </>
  )
}

async function expectTold(): Promise<void> {
  await waitFor(() =>
    expect(toastErrorMock).toHaveBeenCalledWith(UNCONFIRMED_NOTICE, expect.anything()),
  )
  await waitFor(() => expect(refreshMock).toHaveBeenCalled())
}

describe.each([
  ['an event', EventHarness],
  ['a series', SeriesHarness],
])('a lost answer for %s', (_name, Harness) => {
  it('keeps the editor open with what was typed', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'edit' }))
    await user.type(screen.getByRole('textbox', { name: 'Title' }), ' moved')
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    await expectTold()
    expect(screen.getByDisplayValue(/ moved$/)).toBeInTheDocument()
    expect(await screen.findByRole('button', { name: /^save$/i })).toBeEnabled()
  })

  it('tells of a delete', async () => {
    const user = userEvent.setup()
    render(<Harness />)
    await user.click(screen.getByRole('button', { name: 'delete' }))
    await user.click(await screen.findByRole('button', { name: /delete/i }))

    await expectTold()
  })
})

describe('a lost answer for Mark complete', () => {
  it('is told', async () => {
    const user = userEvent.setup()
    render(<EventHarness />)
    await user.click(screen.getByRole('button', { name: 'complete' }))

    await expectTold()
  })
})
