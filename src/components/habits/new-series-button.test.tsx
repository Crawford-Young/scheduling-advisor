import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE } from '@/lib/action-error-notice'
import { NewSeriesButton } from './new-series-button'

const refreshMock = vi.fn()
const createEventMock = vi.fn()
const createSeriesMock = vi.fn()
const toastErrorMock = vi.fn()

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: (input: unknown) => createEventMock(input),
}))
vi.mock('@/server/actions/series', () => ({
  createSeries: (input: unknown) => createSeriesMock(input),
}))
vi.mock('@/lib/ui', () => ({
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button {...props}>{children}</button>
  ),
  toast: { error: (...args: unknown[]) => toastErrorMock(...args) },
}))

interface MockValues {
  readonly title: string
  readonly startAt?: string
  readonly endAt?: string
  readonly tracked?: boolean
  readonly weeklyTarget?: number | null
  readonly locationVisible?: boolean
  readonly descriptionVisible?: boolean
  readonly remindMinutesBefore?: number | null
  readonly recurrence?: { readonly freq: string; readonly weekdays?: readonly number[] }
}

const START = new Date(2026, 0, 7, 7, 0).toISOString()
const END = new Date(2026, 0, 7, 7, 30).toISOString()
const SERIES_SUBMIT: MockValues = {
  title: 'Run',
  startAt: START,
  endAt: END,
  tracked: true,
  weeklyTarget: 2,
  locationVisible: true,
  descriptionVisible: false,
  remindMinutesBefore: 30,
  recurrence: { freq: 'weekly', weekdays: [1, 3] },
}
// With Repeat turned off the dialog clears tracking (a habit is a tracked series).
const ONE_OFF_SUBMIT: MockValues = {
  title: 'Hike',
  startAt: START,
  endAt: END,
  tracked: false,
  weeklyTarget: null,
  remindMinutesBefore: 0,
}

let mountCount = 0

vi.mock('@/components/forms/event-form-dialog', () => ({
  EventFormDialog: (props: {
    open: boolean
    mode?: string
    use24h?: boolean
    defaultVisibility?: string
    shareDetailsByDefault?: boolean
    initialValues?: MockValues
    onOpenChange: (open: boolean) => void
    onSubmit: (values: MockValues) => void
  }) => {
    React.useEffect(() => {
      mountCount += 1
    }, [])
    return props.open ? (
      <div
        role="dialog"
        aria-label="event-form"
        data-mode={props.mode}
        data-use24h={String(props.use24h)}
        data-default-visibility={props.defaultVisibility}
        data-share-details-by-default={String(props.shareDetailsByDefault)}
        data-tracked={String(props.initialValues?.tracked)}
        data-freq={props.initialValues?.recurrence?.freq}
      >
        <button type="button" onClick={() => props.onSubmit(SERIES_SUBMIT)}>
          save-series
        </button>
        <button type="button" onClick={() => props.onSubmit(ONE_OFF_SUBMIT)}>
          save-one-off
        </button>
        <button type="button" onClick={() => props.onOpenChange(false)}>
          close
        </button>
        <button type="button" onClick={() => props.onOpenChange(true)}>
          open-noop
        </button>
      </div>
    ) : null
  },
}))

describe('NewSeriesButton', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mountCount = 0
    createEventMock.mockResolvedValue({ data: { id: 'e' } })
    createSeriesMock.mockResolvedValue({ data: { id: 's' } })
  })

  it('opens a create dialog seeded as a weekly tracked habit', async () => {
    const user = userEvent.setup()
    render(<NewSeriesButton use24h defaultVisibility="friends" />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'New habit' }))

    const dialog = screen.getByRole('dialog', { name: 'event-form' })
    expect(dialog).toHaveAttribute('data-mode', 'create')
    expect(dialog).toHaveAttribute('data-use24h', 'true')
    expect(dialog).toHaveAttribute('data-default-visibility', 'friends')
    expect(dialog).toHaveAttribute('data-tracked', 'true')
    expect(dialog).toHaveAttribute('data-freq', 'weekly')
  })

  it('threads shareDetailsByDefault to the create dialog (seeds the Shared toggles)', async () => {
    const user = userEvent.setup()
    render(<NewSeriesButton shareDetailsByDefault />)
    await user.click(screen.getByRole('button', { name: 'New habit' }))
    expect(screen.getByRole('dialog', { name: 'event-form' })).toHaveAttribute(
      'data-share-details-by-default',
      'true',
    )
  })

  it('carries the Shared flags into createSeries', async () => {
    const user = userEvent.setup()
    render(<NewSeriesButton />)
    await user.click(screen.getByRole('button', { name: 'New habit' }))
    await user.click(screen.getByRole('button', { name: 'save-series' }))
    await waitFor(() =>
      expect(createSeriesMock).toHaveBeenCalledWith(
        expect.objectContaining({ locationVisible: true, descriptionVisible: false }),
      ),
    )
  })

  // cybond-specs#5: the Remind me choice rides into either create action.
  it('carries the reminder lead time into createSeries and createEvent', async () => {
    const user = userEvent.setup()
    render(<NewSeriesButton />)
    await user.click(screen.getByRole('button', { name: 'New habit' }))
    await user.click(screen.getByRole('button', { name: 'save-series' }))
    await waitFor(() =>
      expect(createSeriesMock).toHaveBeenCalledWith(
        expect.objectContaining({ remindMinutesBefore: 30 }),
      ),
    )
    await user.click(screen.getByRole('button', { name: 'New habit' }))
    await user.click(screen.getByRole('button', { name: 'save-one-off' }))
    await waitFor(() =>
      expect(createEventMock).toHaveBeenCalledWith(
        expect.objectContaining({ remindMinutesBefore: 0 }),
      ),
    )
  })

  it('creates a repeating habit through createSeries, then closes and refreshes', async () => {
    const user = userEvent.setup()
    render(<NewSeriesButton />)
    await user.click(screen.getByRole('button', { name: 'New habit' }))
    await user.click(screen.getByRole('button', { name: 'save-series' }))

    await waitFor(() =>
      expect(createSeriesMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Run', tracked: true, weeklyTarget: 2, weekdays: [1, 3] }),
      ),
    )
    expect(createEventMock).not.toHaveBeenCalled()
    await waitFor(() => expect(refreshMock).toHaveBeenCalled())
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('creates a plain, untracked event when Repeat was turned off', async () => {
    const user = userEvent.setup()
    render(<NewSeriesButton />)
    await user.click(screen.getByRole('button', { name: 'New habit' }))
    await user.click(screen.getByRole('button', { name: 'save-one-off' }))

    await waitFor(() =>
      expect(createEventMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Hike', tracked: false, weeklyTarget: null }),
      ),
    )
    expect(createSeriesMock).not.toHaveBeenCalled()
  })

  it('keeps the dialog open and toasts when the create fails', async () => {
    createSeriesMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const user = userEvent.setup()
    render(<NewSeriesButton />)
    await user.click(screen.getByRole('button', { name: 'New habit' }))
    await user.click(screen.getByRole('button', { name: 'save-series' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not create habit'))
    expect(refreshMock).not.toHaveBeenCalled()
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it.each([
    ['save-series', createSeriesMock],
    ['save-one-off', createEventMock],
  ])(
    'keeps the dialog and shows only the update notice when an older build does %s',
    async (button, mock) => {
      mock.mockRejectedValueOnce(new UnrecognizedActionError('Server Action not found'))
      const user = userEvent.setup()
      render(<NewSeriesButton />)
      await user.click(screen.getByRole('button', { name: 'New habit' }))
      await user.click(screen.getByRole('button', { name: button }))

      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
      )
      expect(toastErrorMock).toHaveBeenCalledOnce()
      expect(refreshMock).not.toHaveBeenCalled()
      expect(screen.getByRole('dialog')).toBeInTheDocument()
    },
  )

  it('stays open on an onOpenChange(true) no-op', async () => {
    const user = userEvent.setup()
    render(<NewSeriesButton />)
    await user.click(screen.getByRole('button', { name: 'New habit' }))
    await user.click(screen.getByRole('button', { name: 'open-noop' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('remounts the dialog fresh on each open (no stale draft)', async () => {
    const user = userEvent.setup()
    render(<NewSeriesButton />)
    await user.click(screen.getByRole('button', { name: 'New habit' }))
    await user.click(screen.getByRole('button', { name: 'close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'New habit' }))
    expect(mountCount).toBe(2)
  })
})
