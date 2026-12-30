import * as React from 'react'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  useEventActions,
  useSeriesActions,
  type EventActionsRow,
  type SeriesActionsRow,
} from './use-row-actions'

// Issue #178: a fixed event needs a person's say-so before it is deleted. The
// Events page asks the calendar's own fixed question (`useFixedConfirm`), so
// these tests run the REAL dialogs: only the server actions, the router, the
// toast and the edit form are replaced.

const refreshMock = vi.fn()
const deleteEventMock = vi.fn()
const deleteSeriesMock = vi.fn()
const toastErrorMock = vi.fn()

vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock }),
}))

vi.mock('@/server/actions/events', () => ({
  updateEvent: vi.fn(),
  deleteEvent: (input: unknown) => deleteEventMock(input),
}))

// Asked when a series' delete question opens: nothing was added in these cases.
vi.mock('@/server/actions/series-added', () => ({
  countAddedEvents: () => Promise.resolve({ data: { count: 0, deletable: 0, kept: [] } }),
}))
vi.mock('@/server/actions/series', () => ({
  updateSeries: vi.fn(),
  deleteSeries: (input: unknown) => deleteSeriesMock(input),
  // Asked when a series dialog opens (#285); nothing is kept in these cases.
  countKeptFixedOccurrences: () => Promise.resolve({ data: { count: 0 } }),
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
    imported: false,
    ...over,
  }
}

function Harness({ event }: { readonly event: EventActionsRow }): React.JSX.Element {
  const { openDelete, dialogs } = useEventActions({ event, tracked: false })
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

// Issue #256: a series delete asks no separate fixed question. Its own
// "Delete this series?" dialog is the confirmation, and it says so when the
// series is fixed; the three buttons are the same either way.

const SERIES_FIXED_LINE = 'This series is fixed.'
const SERIES_KEPT_LINE = 'Past and completed events are always kept.'
const SERIES_BUTTONS = ['Cancel', 'Keep events', 'Delete future events too'] as const

function makeSeries(over: Partial<SeriesActionsRow> = {}): SeriesActionsRow {
  return {
    id: 'series-1',
    title: 'Work',
    description: null,
    location: null,
    color: null,
    visibility: 'private',
    locationVisible: false,
    descriptionVisible: false,
    tracked: false,
    fixed: true,
    weeklyTarget: null,
    freq: 'weekly',
    weekdays: [1, 3, 5],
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

function SeriesHarness({ series }: { readonly series: SeriesActionsRow }): React.JSX.Element {
  const { openDelete, dialogs } = useSeriesActions({ series })
  return (
    <main>
      <button type="button" onClick={openDelete}>
        delete-series
      </button>
      {dialogs}
    </main>
  )
}

interface OpenedSeriesDelete {
  readonly user: ReturnType<typeof userEvent.setup>
  readonly dialog: HTMLElement
}

async function openSeriesDelete(series: SeriesActionsRow): Promise<OpenedSeriesDelete> {
  const user = userEvent.setup()
  render(<SeriesHarness series={series} />)
  await user.click(screen.getByRole('button', { name: 'delete-series' }))
  return { user, dialog: await screen.findByRole('alertdialog') }
}

function buttonNames(dialog: HTMLElement): readonly (string | null)[] {
  return within(dialog)
    .getAllByRole('button')
    .map((button) => button.textContent)
}

describe('useSeriesActions: deleting a fixed series (issue #256)', () => {
  beforeEach(() => {
    refreshMock.mockClear()
    toastErrorMock.mockClear()
    deleteSeriesMock.mockReset().mockResolvedValue({ data: { success: true } })
  })
  afterEach(cleanup)

  it('says the series is fixed, as part of what the dialog describes', async () => {
    const { dialog } = await openSeriesDelete(makeSeries())

    expect(dialog).toHaveAccessibleName('Delete this series?')
    expect(within(dialog).getByText(SERIES_FIXED_LINE)).toBeInTheDocument()
    expect(dialog).toHaveAccessibleDescription(`Work ${SERIES_FIXED_LINE} ${SERIES_KEPT_LINE}`)
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1)
    expect(deleteSeriesMock).not.toHaveBeenCalled()
  })

  it('keeps the same three buttons, with no "Delete anyway"', async () => {
    const { dialog } = await openSeriesDelete(makeSeries())

    expect(buttonNames(dialog)).toEqual(SERIES_BUTTONS)
  })

  it('"Keep events" deletes a fixed series in keep mode, with no second question', async () => {
    const { user } = await openSeriesDelete(makeSeries())
    await user.click(screen.getByRole('button', { name: 'Keep events' }))

    await waitFor(() =>
      expect(deleteSeriesMock).toHaveBeenCalledWith({ id: 'series-1', mode: 'keep' }),
    )
    expect(deleteSeriesMock).toHaveBeenCalledTimes(1)
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
  })

  it('"Delete future events too" deletes a fixed series in deleteFuture mode', async () => {
    const { user } = await openSeriesDelete(makeSeries())
    await user.click(screen.getByRole('button', { name: 'Delete future events too' }))

    await waitFor(() =>
      expect(deleteSeriesMock).toHaveBeenCalledWith({ id: 'series-1', mode: 'deleteFuture' }),
    )
    expect(deleteSeriesMock).toHaveBeenCalledTimes(1)
  })

  it('keeps a fixed series when the person cancels', async () => {
    const { user } = await openSeriesDelete(makeSeries())
    await user.click(screen.getByRole('button', { name: 'Cancel' }))

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    expect(deleteSeriesMock).not.toHaveBeenCalled()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('says nothing about fixed for a series that is not, in the same dialog', async () => {
    const { dialog } = await openSeriesDelete(makeSeries({ fixed: false }))

    expect(dialog).toHaveAccessibleName('Delete this series?')
    expect(dialog).toHaveAccessibleDescription(`Work ${SERIES_KEPT_LINE}`)
    expect(screen.queryByText(SERIES_FIXED_LINE)).not.toBeInTheDocument()
    expect(buttonNames(dialog)).toEqual(SERIES_BUTTONS)
  })
})

// Issue #258: a dialog opened from code, not a Trigger, still gives focus back
// to the button that opened it, and a delete in flight cannot be started twice.

describe('delete dialogs return focus to their opener (issue #258)', () => {
  beforeEach(() => {
    deleteEventMock.mockReset().mockResolvedValue({ data: { success: true } })
    deleteSeriesMock.mockReset().mockResolvedValue({ data: { success: true } })
  })
  afterEach(cleanup)

  async function openAndClose(
    harness: React.JSX.Element,
    opener: string,
    close: 'Cancel' | 'Escape',
  ): Promise<HTMLElement> {
    const user = userEvent.setup()
    render(harness)
    const button = screen.getByRole('button', { name: opener })
    await user.click(button)
    await screen.findByRole('alertdialog')
    if (close === 'Escape') await user.keyboard('{Escape}')
    else await user.click(screen.getByRole('button', { name: 'Cancel' }))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
    return button
  }

  for (const close of ['Cancel', 'Escape'] as const) {
    it(`event delete confirm, after ${close}`, async () => {
      const button = await openAndClose(
        <Harness event={makeEvent({ fixed: false })} />,
        'delete-event',
        close,
      )
      await waitFor(() => expect(button).toHaveFocus())
    })

    it(`fixed event question, after ${close}`, async () => {
      const button = await openAndClose(<Harness event={makeEvent()} />, 'delete-event', close)
      await waitFor(() => expect(button).toHaveFocus())
    })

    it(`series delete confirm, after ${close}`, async () => {
      const button = await openAndClose(
        <SeriesHarness series={makeSeries()} />,
        'delete-series',
        close,
      )
      await waitFor(() => expect(button).toHaveFocus())
    })
  }
})

describe('openDelete while a delete is in flight (issue #258)', () => {
  afterEach(cleanup)

  it('does not open a second confirm for an event while its delete runs', async () => {
    let finish: (value: unknown) => void = () => undefined
    deleteEventMock.mockReset().mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const user = userEvent.setup()
    render(<Harness event={makeEvent({ fixed: false })} />)
    await user.click(screen.getByRole('button', { name: 'delete-event' }))
    await user.click(await screen.findByRole('button', { name: 'Confirm delete' }))
    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'delete-event' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    finish({ data: { success: true } })
  })

  it('does not ask the fixed question again while its delete runs', async () => {
    let finish: (value: unknown) => void = () => undefined
    deleteEventMock.mockReset().mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const user = userEvent.setup()
    render(<Harness event={makeEvent()} />)
    await user.click(screen.getByRole('button', { name: 'delete-event' }))
    await user.click(await screen.findByRole('button', { name: 'Delete anyway' }))
    await waitFor(() => expect(deleteEventMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'delete-event' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    finish({ data: { success: true } })
  })

  it('does not open a second confirm for a series while its delete runs', async () => {
    let finish: (value: unknown) => void = () => undefined
    deleteSeriesMock.mockReset().mockReturnValue(new Promise((resolve) => (finish = resolve)))
    const user = userEvent.setup()
    render(<SeriesHarness series={makeSeries()} />)
    await user.click(screen.getByRole('button', { name: 'delete-series' }))
    await user.click(await screen.findByRole('button', { name: 'Keep events' }))
    await waitFor(() => expect(deleteSeriesMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'delete-series' }))
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    finish({ data: { success: true } })
  })
})
