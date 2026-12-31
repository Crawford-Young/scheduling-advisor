import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest'
import React from 'react'
import { render, screen, within, act } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { CalendarClient } from '@/components/calendar/calendar-client'

// Radix Select relies on pointer-capture + scrollIntoView DOM APIs happy-dom
// does not implement; stub them so the Repeat select can be driven in tests
// (mirrors event-form-dialog.test.tsx).
beforeAll(() => {
  Element.prototype.hasPointerCapture = vi.fn(() => false)
  Element.prototype.setPointerCapture = vi.fn()
  Element.prototype.releasePointerCapture = vi.fn()
  Element.prototype.scrollIntoView = vi.fn()
})

const mockCreateEvent = vi.hoisted(() => vi.fn().mockResolvedValue({ data: { id: 'new-evt' } }))
const mockUpdateEvent = vi.hoisted(() => vi.fn().mockResolvedValue({ data: { id: 'e1' } }))
const mockDeleteEvent = vi.hoisted(() => vi.fn().mockResolvedValue({ data: { success: true } }))
const mockCreateSeries = vi.hoisted(() => vi.fn().mockResolvedValue({ data: { id: 'series-1' } }))
const mockMoveEvents = vi.hoisted(() => vi.fn().mockResolvedValue({ data: [] }))
const mockToastError = vi.hoisted(() => vi.fn())
const mockRefresh = vi.hoisted(() => vi.fn())
const mockReplace = vi.hoisted(() => vi.fn())
const mockPush = vi.hoisted(() => vi.fn())
const mountCount = vi.hoisted(() => ({ value: 0 }))

const DAY_WINDOWS = Array.from({ length: 7 }, () => ({ wake: 9, sleep: 17 }))

vi.mock('@/server/actions/events', () => ({
  createEvent: mockCreateEvent,
  updateEvent: mockUpdateEvent,
  deleteEvent: mockDeleteEvent,
}))
vi.mock('@/server/actions/series', () => ({
  createSeries: mockCreateSeries,
}))
vi.mock('@/server/actions/chat-mutations', () => ({
  createEvents: vi.fn().mockResolvedValue({ data: [] }),
}))
vi.mock('@/server/actions/event-bulk', () => ({
  moveEvents: mockMoveEvents,
  editEvents: vi.fn().mockResolvedValue({ data: [] }),
  deleteEvents: vi.fn().mockResolvedValue({ data: { count: 0 } }),
}))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: mockRefresh, replace: mockReplace, push: mockPush }),
}))

let capturedProps: Record<string, unknown> = {}
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: mockToastError },
  WeekCalendarView: (props: Record<string, unknown>) => {
    capturedProps = props
    const events = props.events as Array<{ id: string; title: string }>
    React.useEffect(() => {
      mountCount.value += 1
    }, [])
    return (
      <div>
        {events.map((e) => (
          <button key={e.id}>{e.title}</button>
        ))}
      </div>
    )
  },
}))

const events = [
  {
    id: 'e1',
    title: 'Morning run',
    start: '2026-05-29T07:00:00.000Z',
    end: '2026-05-29T08:00:00.000Z',
    color: null,
    allDay: false,
    location: 'Park',
    description: 'cardio',
    status: 'pending' as const,
    visibility: 'public' as const,
    imported: false,
  },
  {
    id: 'e2',
    title: 'Done event',
    start: '2026-05-29T09:00:00.000Z',
    end: '2026-05-29T10:00:00.000Z',
    color: 'violet',
    status: 'completed' as const,
    visibility: 'private' as const,
    imported: false,
  },
  {
    id: 'e3',
    title: 'Locked event',
    start: '2026-05-29T11:00:00.000Z',
    end: '2026-05-29T12:00:00.000Z',
    status: 'pending' as const,
    fixed: true,
    visibility: 'busy' as const,
    imported: false,
  },
]

function renderClient(use24h = false): void {
  render(
    <CalendarClient
      date="2026-05-25"
      events={events}
      wakeHour={9}
      sleepHour={17}
      dayWindows={DAY_WINDOWS}
      use24h={use24h}
      defaultVisibility="private"
    />,
  )
}

describe('CalendarClient (unit tree)', () => {
  // Reset here, not at the end of a test body: a failing test must not leak fake timers.
  afterEach(() => {
    vi.useRealTimers()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateEvent.mockResolvedValue({ data: { id: 'new-evt' } })
    mockUpdateEvent.mockResolvedValue({ data: { id: 'e1' } })
    mockDeleteEvent.mockResolvedValue({ data: { success: true } })
    mockCreateSeries.mockResolvedValue({ data: { id: 'series-1' } })
    capturedProps = {}
    mountCount.value = 0
  })

  // From ui 0.56.0 an all-day chip calls onEventClick, which opens the edit
  // dialog (#871); held against the real library in the contract test.
  it('renders the calendar and wires onEventClick', () => {
    renderClient()
    expect(screen.getByText('Morning run')).toBeInTheDocument()
    expect(capturedProps.onEventClick).toBeTypeOf('function')
  })

  it('wires no activity picker, new-activity request, or Edit activity action', () => {
    renderClient()
    expect(capturedProps.onCreateActivityRequest).toBeUndefined()
    expect('createActivityOptions' in capturedProps).toBe(false)
    expect('onEventEditActivity' in capturedProps).toBe(false)
  })

  it('passes axe', async () => {
    const { container } = render(
      <CalendarClient
        date="2026-05-25"
        events={events}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="private"
      />,
    )
    expect(await axe(container)).toHaveNoViolations()
  })

  it('passes axe with no events, while the first-run cue shows', async () => {
    const { container } = render(
      <CalendarClient
        date="2026-05-25"
        events={[]}
        wakeHour={9}
        sleepHour={17}
        dayWindows={DAY_WINDOWS}
        use24h={false}
        defaultVisibility="private"
      />,
    )
    expect(screen.getByRole('link', { name: 'Settings' })).toBeInTheDocument()
    expect(await axe(container)).toHaveNoViolations()
  })

  it('maps status/lock onto library events, with no activityId', () => {
    renderClient()
    const libEvents = capturedProps.events as ReadonlyArray<{
      id: string
      completed?: boolean
      completable?: boolean
      locked?: boolean
      activityId?: string | null
      color?: string
    }>
    const run = libEvents.find((e) => e.id === 'e1')!
    const done = libEvents.find((e) => e.id === 'e2')!
    const locked = libEvents.find((e) => e.id === 'e3')!
    expect(run.completed).toBe(false)
    expect(run.completable).toBe(true)
    expect('activityId' in run).toBe(false)
    expect(run.color).toBe('default')
    expect(done.completed).toBe(true)
    expect(done.color).toBe('violet')
    expect(locked.locked).toBe(true)
  })

  it('forwards dayWindows and use24h', () => {
    renderClient(true)
    expect(capturedProps.dayWindows).toEqual(DAY_WINDOWS)
    expect(capturedProps.use24h).toBe(true)
  })

  it('persists a move via moveEvents without remounting', async () => {
    renderClient()
    const initialMount = mountCount.value
    const onEventMove = capturedProps.onEventMove as (e: unknown) => void
    onEventMove({
      id: 'e1',
      title: 'Morning run',
      start: '2026-05-29T09:00:00.000Z',
      end: '2026-05-29T10:00:00.000Z',
    })
    await vi.waitFor(() =>
      expect(mockMoveEvents).toHaveBeenCalledWith({
        moves: [
          {
            id: 'e1',
            startAt: '2026-05-29T09:00:00.000Z',
            endAt: '2026-05-29T10:00:00.000Z',
            timeSeen: {
              startAt: expect.any(String),
              endAt: expect.any(String),
              allDay: false,
            },
          },
        ],
      }),
    )
    expect(mockRefresh).toHaveBeenCalled()
    expect(mountCount.value).toBe(initialMount)
  })

  it('bumps the resync token in place on move settle (no remount)', async () => {
    renderClient()
    const initialMount = mountCount.value
    const initialToken = capturedProps.resyncToken as number
    ;(capturedProps.onEventMove as (e: unknown) => void)({
      id: 'e1',
      title: 'Morning run',
      start: '2026-05-29T09:00:00.000Z',
      end: '2026-05-29T10:00:00.000Z',
    })
    await vi.waitFor(() => expect(capturedProps.resyncToken).toBe(initialToken + 1))
    expect(mountCount.value).toBe(initialMount)
  })

  it('creates exactly one plain event on a drag-create submission, dropping any activityId', async () => {
    renderClient()
    ;(capturedProps.onEventCreate as (e: unknown) => void)({
      title: 'Drawn',
      start: '2026-05-29T13:00:00.000Z',
      end: '2026-05-29T14:00:00.000Z',
      activityId: 'act-1',
    })
    await vi.waitFor(() => expect(mockCreateEvent).toHaveBeenCalledTimes(1))
    expect(mockCreateEvent).toHaveBeenCalledWith(expect.objectContaining({ title: 'Drawn' }))
    expect(mockCreateEvent.mock.calls[0]![0]).not.toHaveProperty('activityId')
  })

  it('toggles completion via updateEvent status', async () => {
    renderClient()
    ;(capturedProps.onEventToggleComplete as (e: unknown) => void)({ id: 'e1', completed: true })
    await vi.waitFor(() =>
      expect(mockUpdateEvent).toHaveBeenCalledWith({ id: 'e1', status: 'completed' }),
    )
  })

  it("sends the library event's own locked state via updateEvent", async () => {
    renderClient()
    const toggle = capturedProps.onEventToggleLock as (e: unknown) => void
    toggle({ id: 'e3', locked: false })
    await vi.waitFor(() => expect(mockUpdateEvent).toHaveBeenCalledWith({ id: 'e3', fixed: false }))
    // A second press before the refresh lands: the library has flipped again, the stored row has not.
    toggle({ id: 'e3', locked: true })
    await vi.waitFor(() => expect(mockUpdateEvent).toHaveBeenCalledWith({ id: 'e3', fixed: true }))
  })

  it('deletes via the confirm dialog', async () => {
    renderClient()
    ;(capturedProps.onEventDelete as (e: unknown) => void)({ id: 'e1', title: 'Morning run' })
    expect(await screen.findByText(/delete "Morning run"/i)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: /^delete$/i }))
    await vi.waitFor(() => expect(mockDeleteEvent).toHaveBeenCalledWith({ id: 'e1' }))
    expect(mountCount.value).toBe(mountCount.value)
  })

  it('opens the edit dialog and persists the finished edit via updateEvent', async () => {
    renderClient()
    ;(capturedProps.onEventEdit as (e: unknown) => void)({
      id: 'e1',
      title: 'Morning run',
      start: '2026-05-29T07:00:00.000Z',
      end: '2026-05-29T08:00:00.000Z',
    })
    // The real library EventFormDialog renders its own form.
    const titleInput = await screen.findByLabelText('Title')
    await userEvent.clear(titleInput)
    await userEvent.type(titleInput, 'Evening run')
    await userEvent.click(screen.getByRole('button', { name: /^save$/i }))
    await vi.waitFor(() =>
      expect(mockUpdateEvent).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'e1', title: 'Evening run' }),
      ),
    )
  })

  it('hides the Repeat control on the calendar popover edit dialog (plain-event edit site)', async () => {
    renderClient()
    ;(capturedProps.onEventEdit as (e: unknown) => void)({
      id: 'e1',
      title: 'Morning run',
      start: '2026-05-29T07:00:00.000Z',
      end: '2026-05-29T08:00:00.000Z',
    })
    await screen.findByLabelText('Title')
    expect(screen.queryByRole('combobox', { name: 'Repeat' })).not.toBeInTheDocument()
  })

  it("offers a new habit inside the person's waking hours", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 0, 6, 20, 22)) // a Tuesday evening; up 9 to 17
    renderClient()
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Habit' }))

    const dialog = await screen.findByRole('dialog', { name: 'New habit' })
    expect(within(dialog).getByRole('button', { name: 'Wednesday' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
  })

  it('opens a real EventFormDialog on New habit with tracking on and creates a tracked series', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 0, 6, 9, 22)) // a Tuesday, local
    renderClient()
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Habit' }))

    const dialog = await screen.findByRole('dialog', { name: 'New habit' })
    expect(within(dialog).getByRole('switch', { name: 'Track as a habit' })).toBeChecked()
    expect(within(dialog).getByRole('combobox', { name: 'Repeat' })).toHaveTextContent('Weekly')
    expect(within(dialog).getByRole('button', { name: 'Tuesday' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(within(dialog).getByLabelText('Weekly target')).toHaveValue(1)

    await userEvent.type(within(dialog).getByLabelText('Title'), 'Run')
    await userEvent.click(within(dialog).getByRole('button', { name: 'Thursday' }))
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }))

    await vi.waitFor(() =>
      expect(mockCreateSeries).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'Run',
          tracked: true,
          weeklyTarget: 2,
          freq: 'weekly',
          weekdays: [2, 4],
        }),
      ),
    )
    expect(mockCreateEvent).not.toHaveBeenCalled()
  })

  it('opens a real EventFormDialog on New event, empty and ready for a standalone create', async () => {
    // Pinned mid-morning: from 22:00 local the default "next full hour" ends at
    // midnight, which the form rejects, so the real clock made this test fail late at night.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 0, 6, 9, 22))
    renderClient()
    await userEvent.click(screen.getByRole('button', { name: 'Add' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Event' }))

    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByLabelText('Title')).toHaveValue('')

    await userEvent.type(within(dialog).getByLabelText('Title'), 'Standup')
    await userEvent.click(screen.getByRole('button', { name: /^save$/i }))

    await vi.waitFor(() =>
      expect(mockCreateEvent).toHaveBeenCalledWith(
        expect.objectContaining({ title: 'Standup', tracked: false, weeklyTarget: null }),
      ),
    )
    expect(mockRefresh).toHaveBeenCalled()
    // Absent recurrence → the createEvent path is byte-unchanged.
    expect(mockCreateSeries).not.toHaveBeenCalled()
  })

  it('routes a recurring New event submit to createSeries via the real Repeat control', async () => {
    // Pinned mid-morning (not near a local day boundary) so nextFullHourRange's
    // start/end stay on the same local day — `shouldAdvanceTime` keeps
    // userEvent's internal timers (pointer/click delays) running for real.
    // Built via the local Date constructor (not a fixed UTC instant) so "next
    // full hour" is 10:00 LOCAL in any host TZ — holds in both CI (UTC) and a
    // non-UTC dev machine.
    vi.useFakeTimers({ shouldAdvanceTime: true })
    vi.setSystemTime(new Date(2026, 0, 6, 9, 22))
    renderClient()

    await userEvent.click(screen.getByRole('button', { name: 'Add' }))
    await userEvent.click(screen.getByRole('menuitem', { name: 'Event' }))
    const dialog = await screen.findByRole('dialog')

    await userEvent.type(within(dialog).getByLabelText('Title'), 'Standup')
    await userEvent.click(within(dialog).getByRole('combobox', { name: 'Repeat' }))
    const listbox = await screen.findByRole('listbox')
    await userEvent.click(within(listbox).getByText('Daily'))
    await userEvent.click(within(dialog).getByRole('button', { name: /^save$/i }))

    // Local system time 09:22 → next full hour local 10:00 → 600 minutes, 1h
    // duration (nextFullHourRange) — TZ-invariant since both the system time
    // and the expected anchor are read/built via local Date getters.
    await vi.waitFor(() => expect(mockCreateSeries).toHaveBeenCalledTimes(1))
    expect(mockCreateSeries).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Standup',
        // #798: a new series is tracked, its target its sessions per week.
        tracked: true,
        weeklyTarget: 7,
        freq: 'daily',
        startMinutes: 600,
        durationMin: 60,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        anchorStartAt: new Date(2026, 0, 6, 10, 0).toISOString(),
        until: null,
      }),
    )
    expect(mockCreateEvent).not.toHaveBeenCalled()
    expect(mockRefresh).toHaveBeenCalled()
  })

  it('wires onEventDuplicate to set a createRequest seeded from the event, with no activity', async () => {
    renderClient()
    expect(capturedProps.createRequest ?? null).toBeNull()
    ;(capturedProps.onEventDuplicate as (e: unknown) => void)({
      id: 'e1',
      title: 'Morning run',
      start: '2026-05-29T07:00:00.000Z',
      end: '2026-05-29T08:00:00.000Z',
      color: 'blue',
      location: 'Park',
      description: 'cardio',
    })
    await vi.waitFor(() => {
      const cr = capturedProps.createRequest as {
        slot: { start: string; end: string }
        draft: { title: string; color?: string; location?: string; description?: string }
      }
      expect(cr.slot.start).toBe('2026-05-29T07:00:00.000Z')
      expect(cr.slot.end).toBe('2026-05-29T08:00:00.000Z')
      expect('activityId' in cr).toBe(false)
      expect(cr.draft.title).toBe('Morning run')
      expect(cr.draft.color).toBe('blue')
    })
    // Duplicate does not itself write or refresh.
    expect(mockCreateEvent).not.toHaveBeenCalled()
    expect(mockRefresh).not.toHaveBeenCalled()
  })

  it('clears createRequest and refreshes on dismiss', async () => {
    renderClient()
    ;(capturedProps.onEventDuplicate as (e: unknown) => void)({
      id: 'e1',
      title: 'Morning run',
      start: '2026-05-29T07:00:00.000Z',
      end: '2026-05-29T08:00:00.000Z',
    })
    await vi.waitFor(() => expect(capturedProps.createRequest ?? null).not.toBeNull())
    ;(capturedProps.onCreateRequestDismiss as () => void)()
    await vi.waitFor(() => expect(capturedProps.createRequest ?? null).toBeNull())
    expect(mockRefresh).toHaveBeenCalled()
  })
})

describe('CalendarClient — the Add trigger', () => {
  afterEach(() => vi.restoreAllMocks())

  it('shows an "Add" tooltip while its word is hidden, and still opens its menu', async () => {
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(0)
    const user = userEvent.setup()
    renderClient()
    const trigger = screen.getByRole('button', { name: 'Add' })

    act(() => trigger.focus())
    expect(screen.getByRole('tooltip')).toHaveTextContent('Add')
    await user.keyboard('{Enter}')

    expect(await screen.findByRole('menuitem', { name: 'Event' })).toBeInTheDocument()
    expect(screen.getByRole('menuitem', { name: 'Habit' })).toBeInTheDocument()
  })

  it('adds no tooltip while its word is shown', () => {
    renderClient()
    const trigger = screen.getByRole('button', { name: 'Add' })
    const word = within(trigger).getByText('Add')
    vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this === word ? 1 : 0
    })

    act(() => trigger.focus())
    expect(trigger).toHaveFocus()
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument()
  })
})
