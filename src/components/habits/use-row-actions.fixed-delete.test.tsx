import * as React from 'react'
import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useEventActions, type EventActionsRow } from './use-row-actions'

// Issue #178: a fixed event needs a person's say-so before it is deleted. The
// Events page asks the calendar's own fixed question (`useFixedConfirm`), so
// these tests run the REAL dialogs: only the server actions, the router, the
// toast and the edit form are replaced.

const refreshMock = vi.fn()
const deleteEventMock = vi.fn()
const toastErrorMock = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock }),
}))

vi.mock('@/server/actions/events', () => ({
  updateEvent: vi.fn(),
  deleteEvent: (input: unknown) => deleteEventMock(input),
}))

vi.mock('@/server/actions/series', () => ({
  updateSeries: vi.fn(),
  deleteSeries: vi.fn(),
}))

vi.mock('@/components/forms/event-form-dialog', () => ({
  EventFormDialog: () => null,
}))

vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
}))

function makeEvent(over: Partial<EventActionsRow> = {}): EventActionsRow {
  return {
    id: 'evt-1',
    title: 'Work',
    startAt: '2026-07-02T09:00:00.000Z',
    endAt: '2026-07-02T17:00:00.000Z',
    allDay: false,
    color: null,
    location: null,
    description: null,
    status: 'pending',
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    fixed: true,
    details: [],
    remindMinutesBefore: null,
    ...over,
  }
}

function Harness({ event }: { readonly event: EventActionsRow }): React.JSX.Element {
  const { openDelete, dialogs } = useEventActions({ event })
  return (
    <main>
      <button type="button" onClick={openDelete}>
        delete-event
      </button>
      {dialogs}
    </main>
  )
}

describe('useEventActions: deleting a fixed event (issue #178)', () => {
  beforeEach(() => {
    refreshMock.mockClear()
    toastErrorMock.mockClear()
    deleteEventMock.mockReset().mockResolvedValue({ data: { success: true } })
  })
  afterEach(cleanup)

  it('asks the fixed question, naming the event, instead of the plain delete confirm', async () => {
    const user = userEvent.setup()
    render(<Harness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'delete-event' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveAccessibleName('This is a fixed event')
    expect(dialog).toHaveAccessibleDescription('Delete "Work" anyway?')
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Confirm delete' })).not.toBeInTheDocument()
    expect(deleteEventMock).not.toHaveBeenCalled()
  })

  it('deletes once the person chooses "Delete anyway", with no second question', async () => {
    const user = userEvent.setup()
    render(<Harness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'delete-event' }))
    await screen.findByRole('alertdialog')
    await user.click(screen.getByRole('button', { name: 'Delete anyway' }))

    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledWith({ id: 'evt-1' }))
    expect(deleteEventMock).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })

  it('keeps the event when the person cancels', async () => {
    const user = userEvent.setup()
    render(<Harness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'delete-event' }))
    await screen.findByRole('alertdialog')
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(deleteEventMock).not.toHaveBeenCalled()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('keeps the event when the person presses Escape', async () => {
    const user = userEvent.setup()
    render(<Harness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'delete-event' }))
    await screen.findByRole('alertdialog')
    await user.keyboard('{Escape}')

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(deleteEventMock).not.toHaveBeenCalled()
  })

  it('toasts and does not refresh when the confirmed delete fails', async () => {
    deleteEventMock.mockResolvedValueOnce({ error: 'Not found' })
    const user = userEvent.setup()
    render(<Harness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'delete-event' }))
    await screen.findByRole('alertdialog')
    await user.click(screen.getByRole('button', { name: 'Delete anyway' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not delete event'))
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('asks about a fixed event with no time set', async () => {
    const user = userEvent.setup()
    render(<Harness event={makeEvent({ startAt: null, endAt: null })} />)
    await user.click(screen.getByRole('button', { name: 'delete-event' }))

    expect(await screen.findByRole('alertdialog')).toHaveAccessibleDescription(
      'Delete "Work" anyway?',
    )
    await user.click(screen.getByRole('button', { name: 'Delete anyway' }))
    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledWith({ id: 'evt-1' }))
  })

  it('still asks the plain delete confirm for an event that is not fixed', async () => {
    const user = userEvent.setup()
    render(<Harness event={makeEvent({ fixed: false, title: 'Dentist' })} />)
    await user.click(screen.getByRole('button', { name: 'delete-event' }))

    const dialog = await screen.findByRole('alertdialog')
    expect(dialog).toHaveAccessibleName('Delete this event?')
    expect(screen.queryByRole('button', { name: 'Delete anyway' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledWith({ id: 'evt-1' }))
  })
})
