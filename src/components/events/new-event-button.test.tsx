import * as React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ALREADY_SAVED } from '@/lib/already-saved'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { STALE_BUILD_NOTICE, UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import { EARLIER_TRY_REFUSED, NOT_SENT_AGAIN } from '@/components/forms/create-once'
import { forgetSentView } from '@/components/events/sent-view'
import { DEFAULT_EVENTS_VIEW, type EventsView } from '@/lib/events-view'
import { NewEventButton } from './new-event-button'

/** What a notice of more than one short line is shown with. */
const LONG = { duration: 15_000, className: 'whitespace-pre-line' }

const refreshMock = vi.fn()
const createEventMock = vi.fn()
const updateEventMock = vi.fn()
const createSeriesMock = vi.fn()
const toastErrorMock = vi.fn()
const toastSuccessMock = vi.fn()
const showRowMock = vi.fn()
const createEventsMock = vi.fn()
const replaceMock = vi.fn()

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock, replace: replaceMock }),
}))
vi.mock('@/components/events/show-row', () => ({
  showRow: (...args: unknown[]) => showRowMock(...args),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: (input: unknown) => createEventMock(input),
  updateEvent: (input: unknown) => updateEventMock(input),
}))
vi.mock('@/server/actions/chat-mutations', () => ({
  createEvents: (input: unknown) => createEventsMock(input),
}))
vi.mock('@/server/actions/series', () => ({
  createSeries: (input: unknown) => createSeriesMock(input),
}))
vi.mock('@/lib/ui', () => ({
  Button: ({ children, ...props }: React.ComponentProps<'button'>) => (
    <button {...props}>{children}</button>
  ),
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args),
    success: (...args: unknown[]) => toastSuccessMock(...args),
  },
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
  readonly repeatOn?: readonly number[]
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

// A day that has not ended when these tests run, and one that has.
const AHEAD: MockValues = {
  ...ONE_OFF_SUBMIT,
  startAt: new Date(2099, 0, 7, 7).toISOString(),
  endAt: new Date(2099, 0, 7, 8).toISOString(),
}

let mountCount = 0
let oneOff: MockValues = ONE_OFF_SUBMIT

vi.mock('@/components/forms/event-form-dialog', () => ({
  EventFormDialog: (props: {
    open: boolean
    mode?: string
    use24h?: boolean
    defaultVisibility?: string
    shareDetailsByDefault?: boolean
    initialValues?: MockValues
    showRepeatOn?: boolean
    myTemplates?: readonly { readonly name: string }[]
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
        data-start={props.initialValues?.startAt}
        data-repeat-on={String(props.showRepeatOn)}
        data-templates={props.myTemplates?.map((template) => template.name).join()}
      >
        <button type="button" onClick={() => props.onSubmit(SERIES_SUBMIT)}>
          save-series
        </button>
        <button type="button" onClick={() => props.onSubmit(oneOff)}>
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

describe('NewEventButton', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mountCount = 0
    forgetSentView()
    oneOff = ONE_OFF_SUBMIT
    createEventsMock.mockResolvedValue({ data: [] })
    createEventMock.mockResolvedValue({ data: { id: 'e' } })
    createSeriesMock.mockResolvedValue({ data: { id: 's' } })
  })

  it("offers a start inside the person's waking hours", async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date(2026, 0, 7, 23, 30))
    const user = userEvent.setup()
    render(<NewEventButton dayWindows={Array(7).fill({ wake: 7, sleep: 23 })} />)

    await user.click(screen.getByRole('button', { name: 'New event' }))

    expect(screen.getByRole('dialog')).toHaveAttribute(
      'data-start',
      new Date(2026, 0, 8, 7).toISOString(),
    )
    vi.useRealTimers()
  })

  it('opens the create form with no repeat and no tracking chosen', async () => {
    const user = userEvent.setup()
    render(<NewEventButton use24h defaultVisibility="friends" />)
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'New event' }))

    const dialog = screen.getByRole('dialog', { name: 'event-form' })
    expect(dialog).toHaveAttribute('data-mode', 'create')
    expect(dialog).toHaveAttribute('data-use24h', 'true')
    expect(dialog).toHaveAttribute('data-default-visibility', 'friends')
    expect(dialog).toHaveAttribute('data-tracked', 'undefined')
    expect(dialog).not.toHaveAttribute('data-freq')
  })

  it("offers the copy days and the person's own templates, as the calendar does", async () => {
    const user = userEvent.setup()
    const templates = [{ id: 't', name: 'Warm up' }] as unknown as React.ComponentProps<
      typeof NewEventButton
    >['myTemplates']
    render(<NewEventButton myTemplates={templates} />)
    await user.click(screen.getByRole('button', { name: 'New event' }))

    const dialog = screen.getByRole('dialog', { name: 'event-form' })
    expect(dialog).toHaveAttribute('data-repeat-on', 'true')
    expect(dialog).toHaveAttribute('data-templates', 'Warm up')
  })

  it('makes one event per copied day in one call', async () => {
    oneOff = { ...AHEAD, repeatOn: [5] }
    const user = userEvent.setup()
    render(<NewEventButton />)
    await user.click(screen.getByRole('button', { name: 'New event' }))
    await user.click(screen.getByRole('button', { name: 'save-one-off' }))

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(createEventsMock).toHaveBeenCalledOnce()
    expect(createEventMock).not.toHaveBeenCalled()
  })

  // cybond-specs#87: what was just made is not left to vanish in the list.
  describe('the notice after a save', () => {
    async function save(button: string, view: Partial<EventsView> = {}): Promise<void> {
      const user = userEvent.setup()
      render(<NewEventButton view={{ ...DEFAULT_EVENTS_VIEW, ...view }} />)
      await user.click(screen.getByRole('button', { name: 'New event' }))
      await user.click(screen.getByRole('button', { name: button }))
      await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    }

    function showIt(): void {
      expect(toastSuccessMock).toHaveBeenCalledExactlyOnceWith('Event added', {
        action: { label: 'Show it', onClick: expect.any(Function) },
      })
      const [, options] = toastSuccessMock.mock.calls[0] as [
        string,
        { readonly action: { readonly onClick: () => void } },
      ]
      options.action.onClick()
    }

    it("searches for a one-off's title, filters off and Past open, and asks for its row", async () => {
      oneOff = AHEAD
      createEventMock.mockResolvedValueOnce({ data: { id: 'new-1' } })
      await save('save-one-off', { type: 'repeating', tracking: 'tracked', sort: 'name' })

      showIt()

      expect(replaceMock).toHaveBeenCalledWith('/events?q=Hike&sort=name&past=1', {
        scroll: false,
      })
      expect(showRowMock).toHaveBeenCalledExactlyOnceWith({ key: 'event-new-1', q: 'Hike' })
    })

    it("asks for a series' row", async () => {
      createSeriesMock.mockResolvedValueOnce({ data: { id: 'series-1' } })
      await save('save-series')

      showIt()

      expect(showRowMock).toHaveBeenCalledExactlyOnceWith({ key: 'series-series-1', q: 'Run' })
    })

    it('asks for the first of several copies', async () => {
      oneOff = { ...AHEAD, repeatOn: [5] }
      createEventsMock.mockResolvedValueOnce({ data: [{ id: 'a' }, { id: 'b' }] })
      await save('save-one-off')

      showIt()

      expect(showRowMock).toHaveBeenCalledExactlyOnceWith({ key: 'event-a', q: 'Hike' })
    })
  })

  it('threads shareDetailsByDefault to the create dialog (seeds the Shared toggles)', async () => {
    const user = userEvent.setup()
    render(<NewEventButton shareDetailsByDefault />)
    await user.click(screen.getByRole('button', { name: 'New event' }))
    expect(screen.getByRole('dialog', { name: 'event-form' })).toHaveAttribute(
      'data-share-details-by-default',
      'true',
    )
  })

  it('carries the Shared flags into createSeries', async () => {
    const user = userEvent.setup()
    render(<NewEventButton />)
    await user.click(screen.getByRole('button', { name: 'New event' }))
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
    render(<NewEventButton />)
    await user.click(screen.getByRole('button', { name: 'New event' }))
    await user.click(screen.getByRole('button', { name: 'save-series' }))
    await waitFor(() =>
      expect(createSeriesMock).toHaveBeenCalledWith(
        expect.objectContaining({ remindMinutesBefore: 30 }),
      ),
    )
    await user.click(screen.getByRole('button', { name: 'New event' }))
    await user.click(screen.getByRole('button', { name: 'save-one-off' }))
    await waitFor(() =>
      expect(createEventMock).toHaveBeenCalledWith(
        expect.objectContaining({ remindMinutesBefore: 0 }),
      ),
    )
  })

  it('creates a repeating series through createSeries, then closes and refreshes', async () => {
    const user = userEvent.setup()
    render(<NewEventButton />)
    await user.click(screen.getByRole('button', { name: 'New event' }))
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
    render(<NewEventButton />)
    await user.click(screen.getByRole('button', { name: 'New event' }))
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
    render(<NewEventButton />)
    await user.click(screen.getByRole('button', { name: 'New event' }))
    await user.click(screen.getByRole('button', { name: 'save-series' }))

    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledWith('Could not create event'))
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
      render(<NewEventButton />)
      await user.click(screen.getByRole('button', { name: 'New event' }))
      await user.click(screen.getByRole('button', { name: button }))

      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith(STALE_BUILD_NOTICE, expect.anything()),
      )
      expect(toastErrorMock).toHaveBeenCalledOnce()
      expect(refreshMock).not.toHaveBeenCalled()
      expect(screen.getByRole('dialog')).toBeInTheDocument()
    },
  )

  describe('when a save gets no answer', () => {
    beforeEach(() => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}')))
      return () => vi.unstubAllGlobals()
    })

    const ids = (mock: typeof createSeriesMock): readonly unknown[] =>
      mock.mock.calls.map(([sent]) => (sent as { readonly id: unknown }).id)

    it('stays open, sends the same series again and says an earlier try may be saved', async () => {
      createSeriesMock
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockResolvedValueOnce({ error: 'refused' })
      const user = userEvent.setup()
      render(<NewEventButton />)
      await user.click(screen.getByRole('button', { name: 'New event' }))
      await user.click(screen.getByRole('button', { name: 'save-series' }))
      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenCalledWith(UNCONFIRMED_NOTICE, expect.anything()),
      )
      expect(screen.getByRole('dialog')).toBeInTheDocument()
      await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())

      await user.click(screen.getByRole('button', { name: 'save-series' }))
      await waitFor(() =>
        expect(toastErrorMock).toHaveBeenLastCalledWith(EARLIER_TRY_REFUSED, LONG),
      )
      const [first, second] = ids(createSeriesMock)
      expect(first).toEqual(expect.any(String))
      expect(second).toBe(first)
    })

    it('stays open when the stored event differs, says how, and sends nothing more', async () => {
      const stored = {
        startAt: new Date(START),
        endAt: new Date(END),
        visibility: 'busy',
        locationVisible: false,
        descriptionVisible: false,
        details: [],
        title: 'Walk',
      }
      createEventMock
        .mockRejectedValueOnce(new TypeError('Failed to fetch'))
        .mockImplementationOnce((sent: object) =>
          Promise.resolve({
            data: { ...sent, ...stored },
          }),
        )
      const user = userEvent.setup()
      render(<NewEventButton />)
      await user.click(screen.getByRole('button', { name: 'New event' }))
      await user.click(screen.getByRole('button', { name: 'save-one-off' }))
      await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())

      const told = `${ALREADY_SAVED}\nStored title: Walk.`
      for (const button of ['save-one-off', 'save-series']) {
        toastErrorMock.mockClear()
        refreshMock.mockClear()
        await user.click(screen.getByRole('button', { name: button }))
        await waitFor(() => expect(toastErrorMock).toHaveBeenLastCalledWith(told, LONG))
        expect(refreshMock).toHaveBeenCalledOnce()
        expect(screen.getByRole('dialog')).toBeInTheDocument()
      }
      expect(createEventMock).toHaveBeenCalledTimes(2)
      expect(createSeriesMock).not.toHaveBeenCalled()
    })

    it('sends nothing while Repeat is switched, and the same event when it is switched back', async () => {
      createEventMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      createEventMock.mockResolvedValueOnce({ error: 'refused' })
      const user = userEvent.setup()
      render(<NewEventButton />)
      await user.click(screen.getByRole('button', { name: 'New event' }))
      await user.click(screen.getByRole('button', { name: 'save-one-off' }))
      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledOnce())
      for (const presses of [1, 2]) {
        await user.click(screen.getByRole('button', { name: 'save-series' }))
        await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1 + presses))
        expect(toastErrorMock).toHaveBeenLastCalledWith(NOT_SENT_AGAIN, LONG)
        expect(screen.getByRole('dialog')).toBeInTheDocument()
      }
      expect(createSeriesMock).not.toHaveBeenCalled()

      await user.click(screen.getByRole('button', { name: 'save-one-off' }))
      await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(2))
      const [first, second] = ids(createEventMock)
      expect(first).toEqual(expect.any(String))
      expect(second).toBe(first)
    })
  })

  it('says only that it was not created after refusals, with nothing about an earlier try', async () => {
    createEventMock.mockResolvedValue({ error: 'refused' })
    const user = userEvent.setup()
    render(<NewEventButton />)
    await user.click(screen.getByRole('button', { name: 'New event' }))
    for (const times of [1, 2]) {
      await user.click(screen.getByRole('button', { name: 'save-one-off' }))
      await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(times))
      expect(toastErrorMock).toHaveBeenLastCalledWith('Could not create event')
    }
    await user.click(screen.getByRole('button', { name: 'save-series' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
  })

  it('stays open on an onOpenChange(true) no-op', async () => {
    const user = userEvent.setup()
    render(<NewEventButton />)
    await user.click(screen.getByRole('button', { name: 'New event' }))
    await user.click(screen.getByRole('button', { name: 'open-noop' }))
    expect(screen.getByRole('dialog')).toBeInTheDocument()
  })

  it('remounts the dialog fresh on each open (no stale draft)', async () => {
    const user = userEvent.setup()
    render(<NewEventButton />)
    await user.click(screen.getByRole('button', { name: 'New event' }))
    await user.click(screen.getByRole('button', { name: 'close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'New event' }))
    expect(mountCount).toBe(2)
  })
})
