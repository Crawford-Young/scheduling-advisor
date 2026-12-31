import * as React from 'react'
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, expect, it, vi, beforeEach, afterEach, afterAll } from 'vitest'
import { axe } from 'jest-axe'
import { ClockSettingProvider } from './clock-setting'
import { EventProposalCard } from './event-proposal-card'
import { HIT_AREA_44_CLASS } from '@/lib/hit-area'
import { createEvent } from '@/server/actions/events'
import { createSeries } from '@/server/actions/series'
import { localDayRange } from '@/lib/chat/day-range'
import { createSeriesSchema } from '@/lib/schemas/series'
import { generateSeriesSeeds } from '@/lib/series-generation'
import type { DayEvent } from './day-proposal-preview'
import type { DetailBlock } from '@/lib/schemas/detail-blocks'
import { isSignedOutActionError, SIGNED_OUT_ACTION_MESSAGE } from '@/lib/login-callback'
import { STALE_BUILD_NOTICE, UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import { EARLIER_TRY_REFUSED } from '@/components/forms/create-once'
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'

const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('@/lib/ui', () => ({
  Card: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CardContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  Badge: ({ children, className }: { children: React.ReactNode; className?: string }) => (
    <span className={className}>{children}</span>
  ),
  Button: ({ children, ...rest }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button {...rest}>{children}</button>
  ),
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  toast: { error: toastErrorMock },
}))

vi.mock('@/lib/client-error', () => ({ reportBoundaryError: vi.fn(), sendClientError: vi.fn() }))
vi.mock('@/server/actions/events', () => ({ createEvent: vi.fn() }))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))

// #485: the proxy answers a signed-out server action 401, thrown as this error.
const SIGNED_OUT = new Error(SIGNED_OUT_ACTION_MESSAGE)
const noticeSignedOutMock = vi.hoisted(() => vi.fn<(error: unknown) => boolean>())
vi.mock('@/lib/signed-out-notice', () => ({ noticeSignedOut: noticeSignedOutMock }))

const createEventMock = vi.mocked(createEvent)
const createSeriesMock = vi.mocked(createSeries)

// Local-wall-clock ISO — constructed the SAME way the component does so the
// assertion holds in any host TZ (CI is UTC, dev is Eastern). Never a literal.
const EXPECTED_START = new Date(2026, 5, 2, 9, 0).toISOString()
const EXPECTED_END = new Date(2026, 5, 2, 10, 0).toISOString()

const CREATE_ID = '3b9f1c2e-4b8a-4e7a-9c3b-2f6d5e4a1b0c'

function baseProps() {
  return {
    createId: CREATE_ID,
    title: 'Standup',
    date: '2026-06-02',
    start: '09:00',
    end: '10:00',
    onConfirmed: vi.fn(),
    onDenied: vi.fn(),
    // The parent looks the day up once and passes the result down (cybond-specs#9).
    dayRange: localDayRange('2026-06-02'),
    dayLookup: { status: 'ready', events: [] } as const,
  }
}

type CreateEventResult = Awaited<ReturnType<typeof createEvent>>
type CreateSeriesResult = Awaited<ReturnType<typeof createSeries>>

describe('EventProposalCard', () => {
  beforeEach(() => {
    createEventMock.mockReset()
    createSeriesMock.mockReset()
    createEventMock.mockResolvedValue({
      data: { id: 'event-1', title: 'Standup' },
    } as CreateEventResult)
    createSeriesMock.mockResolvedValue({
      data: { id: 'series-1', title: 'Standup' },
    } as CreateSeriesResult)
    noticeSignedOutMock.mockReset()
    noticeSignedOutMock.mockImplementation((error) => isSignedOutActionError(error))
    toastErrorMock.mockReset()
  })

  describe('the day and the times', () => {
    // The card leaves the year out of a date in this one.
    beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 5, 1, 12) }))
    afterEach(() => void vi.useRealTimers())

    it('renders the title, the friendly day and the times', () => {
      render(<EventProposalCard {...baseProps()} />)
      expect(screen.getByText('Standup')).toBeInTheDocument()
      expect(screen.getByText('Tue, Jun 2 · 9:00 AM – 10:00 AM')).toBeInTheDocument()
    })

    it('renders the times by the 24-hour clock for a person who set it', () => {
      render(
        <ClockSettingProvider use24h>
          <EventProposalCard {...baseProps()} />
        </ClockSettingProvider>,
      )
      expect(screen.getByText('Tue, Jun 2 · 09:00 – 10:00')).toBeInTheDocument()
    })

    it('writes an end at midnight as 12:00 AM, not noon', () => {
      render(<EventProposalCard {...baseProps()} start="23:00" end="24:00" />)
      expect(screen.getByText('Tue, Jun 2 · 11:00 PM – 12:00 AM')).toBeInTheDocument()
    })
  })

  it('renders a description when provided', () => {
    render(<EventProposalCard {...baseProps()} description="Daily sync" />)
    expect(screen.getByText('Daily sync')).toBeInTheDocument()
  })

  it('renders a preview slot when provided', () => {
    render(<EventProposalCard {...baseProps()} preview={<div data-testid="preview" />} />)
    expect(screen.getByTestId('preview')).toBeInTheDocument()
  })

  it('renders a weekly recurrence summary collapsing contiguous weekdays to a range', () => {
    render(
      <EventProposalCard
        {...baseProps()}
        recurrence="weekly"
        recurrenceDays={['Mon', 'Tue', 'Wed', 'Thu', 'Fri']}
        recurrenceCount={8}
      />,
    )
    expect(screen.getByText('Repeats weekly · Mon–Fri · 8 weeks')).toBeInTheDocument()
  })

  it('writes a one-week run in the singular', () => {
    render(
      <EventProposalCard
        {...baseProps()}
        recurrence="weekly"
        recurrenceDays={['Mon', 'Wed', 'Fri']}
        recurrenceCount={1}
      />,
    )
    expect(screen.getByText('Repeats weekly · Mon · Wed · Fri · 1 week')).toBeInTheDocument()
  })

  it('joins non-contiguous weekdays with a middot', () => {
    render(
      <EventProposalCard
        {...baseProps()}
        recurrence="weekly"
        recurrenceDays={['Mon', 'Fri']}
        recurrenceCount={4}
      />,
    )
    expect(screen.getByText('Repeats weekly · Mon · Fri · 4 weeks')).toBeInTheDocument()
  })

  it('renders a daily recurrence summary with a day count', () => {
    render(<EventProposalCard {...baseProps()} recurrence="daily" recurrenceCount={4} />)
    expect(screen.getByText('Repeats daily · 4 days')).toBeInTheDocument()
  })

  it('renders a monthly recurrence summary with a month count', () => {
    render(<EventProposalCard {...baseProps()} recurrence="monthly" recurrenceCount={6} />)
    expect(screen.getByText('Repeats monthly · 6 months')).toBeInTheDocument()
  })

  it('renders a recurrence summary without a count segment when count is omitted', () => {
    render(<EventProposalCard {...baseProps()} recurrence="daily" />)
    expect(screen.getByText('Repeats daily')).toBeInTheDocument()
  })

  it('renders no recurrence summary for a single event', () => {
    render(<EventProposalCard {...baseProps()} />)
    expect(screen.queryByText(/^Repeats/)).not.toBeInTheDocument()
  })

  it('creates a real event series (createSeries) on confirm for a weekly recurrence, never createEvent', async () => {
    render(
      <EventProposalCard
        {...baseProps()}
        recurrence="weekly"
        recurrenceDays={['Mon', 'Fri']}
        recurrenceCount={8}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(createSeriesMock).toHaveBeenCalled())
    const arg = createSeriesMock.mock.calls[0]![0] as Record<string, unknown>
    expect(arg).toMatchObject({
      title: 'Standup',
      freq: 'weekly',
      weekdays: [1, 5], // Mon, Fri (Sun-first index)
      startMinutes: 9 * 60,
      durationMin: 60,
      anchorStartAt: EXPECTED_START,
    })
    expect(arg.timeZone).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
    expect(createEventMock).not.toHaveBeenCalled()
  })

  it('falls back to the anchor weekday when a weekly recurrence carries no recurrenceDays', async () => {
    render(<EventProposalCard {...baseProps()} recurrence="weekly" recurrenceCount={4} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(createSeriesMock).toHaveBeenCalled())
    const arg = createSeriesMock.mock.calls[0]![0] as { weekdays: readonly number[] }
    // 2026-06-02 is a Tuesday (index 2).
    expect(arg.weekdays).toEqual([2])
  })

  it('sends dayOfMonth (never weekdays) for a monthly recurrence', async () => {
    render(<EventProposalCard {...baseProps()} recurrence="monthly" recurrenceCount={6} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(createSeriesMock).toHaveBeenCalled())
    const arg = createSeriesMock.mock.calls[0]![0] as Record<string, unknown>
    expect(arg.dayOfMonth).toBe(2)
    expect(arg).not.toHaveProperty('weekdays')
  })

  it('sends neither weekdays nor dayOfMonth for a daily recurrence', async () => {
    render(<EventProposalCard {...baseProps()} recurrence="daily" recurrenceCount={4} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(createSeriesMock).toHaveBeenCalled())
    const arg = createSeriesMock.mock.calls[0]![0] as Record<string, unknown>
    expect(arg).not.toHaveProperty('weekdays')
    expect(arg).not.toHaveProperty('dayOfMonth')
  })

  it('sends a computed until date when recurrenceCount is present', async () => {
    render(<EventProposalCard {...baseProps()} recurrence="daily" recurrenceCount={4} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(createSeriesMock).toHaveBeenCalled())
    const arg = createSeriesMock.mock.calls[0]![0] as { until: Date }
    // anchor 2026-06-02 + 3 days = 2026-06-05, local end-of-day.
    expect(arg.until.getFullYear()).toBe(2026)
    expect(arg.until.getMonth()).toBe(5)
    expect(arg.until.getDate()).toBe(5)
    expect(arg.until.getHours()).toBe(23)
    expect(arg.until.getMinutes()).toBe(59)
  })

  it('sends a null until when recurrenceCount is omitted (infinite series)', async () => {
    render(<EventProposalCard {...baseProps()} recurrence="daily" />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(createSeriesMock).toHaveBeenCalled())
    const arg = createSeriesMock.mock.calls[0]![0] as { until: Date | null }
    expect(arg.until).toBeNull()
  })

  it('creates a single event via createEvent (not createSeries) for a non-recurring proposal', async () => {
    render(<EventProposalCard {...baseProps()} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(createEventMock).toHaveBeenCalled())
    expect(createEventMock).toHaveBeenCalledWith({
      id: CREATE_ID,
      title: 'Standup',
      startAt: EXPECTED_START,
      endAt: EXPECTED_END,
    })
    expect(createSeriesMock).not.toHaveBeenCalled()
  })

  it('marks the confirmed transcript line as recurring for a series', async () => {
    const append = vi.fn()
    render(
      <EventProposalCard {...baseProps()} append={append} recurrence="daily" recurrenceCount={4} />,
    )
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() =>
      expect(append).toHaveBeenCalledWith({
        role: 'user',
        content: '[CONFIRMED] Standup — 2026-06-02 09:00–10:00 (recurring)',
      }),
    )
  })

  // createSeries returns a SERIES id, not an event row: handing it on as a
  // created event would plant a fake single-event chip keyed by the series id.
  it('fires onConfirmed with no created event for a series (F-27)', async () => {
    const props = baseProps()
    render(<EventProposalCard {...props} recurrence="daily" recurrenceCount={4} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(props.onConfirmed).toHaveBeenCalledTimes(1))
    expect(props.onConfirmed).toHaveBeenCalledWith(undefined)
  })

  // Visibility is account-defaulted server-side (createSeries/createEvent read
  // calendarPrefs.defaultVisibility when the payload omits it), so the card must
  // never stamp its own value over the user's Settings default.
  it('leaves visibility to the account default on a recurring confirm (F-27)', async () => {
    render(<EventProposalCard {...baseProps()} recurrence="weekly" recurrenceDays={['Mon']} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(createSeriesMock).toHaveBeenCalledTimes(1))
    expect(createSeriesMock.mock.calls[0]![0]).not.toHaveProperty('visibility')
  })

  it('leaves visibility to the account default on a one-off confirm', async () => {
    render(<EventProposalCard {...baseProps()} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1))
    expect(createEventMock.mock.calls[0]![0]).not.toHaveProperty('visibility')
  })

  it('passes the typed description through as-is on confirm', async () => {
    render(<EventProposalCard {...baseProps()} description="Daily sync" />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() =>
      expect(createEventMock).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'Daily sync' }),
      ),
    )
  })

  it('passes the typed description through on a recurring confirm too', async () => {
    render(
      <EventProposalCard
        {...baseProps()}
        description="Daily sync"
        recurrence="daily"
        recurrenceCount={4}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() =>
      expect(createSeriesMock).toHaveBeenCalledWith(
        expect.objectContaining({ description: 'Daily sync' }),
      ),
    )
  })

  describe("built from one of the person's templates (cybond-specs#45)", () => {
    const DETAILS: readonly DetailBlock[] = [
      {
        id: 'b6a1e3f0-1c2d-4e5f-8a9b-0c1d2e3f4a5b',
        kind: 'checklist',
        label: 'Warm-up',
        items: [{ id: 'c7b2f4a1-2d3e-4f60-9b0c-1d2e3f4a5b6c', text: 'Hips', done: false }],
        shared: false,
      },
    ]

    it('names the template as plain text', () => {
      render(<EventProposalCard {...baseProps()} templateName="Leg day" details={DETAILS} />)
      expect(screen.getByText('From template: Leg day')).toBeInTheDocument()
    })

    it('shows no template line for a plain proposal', () => {
      render(<EventProposalCard {...baseProps()} />)
      expect(screen.queryByText(/From template/)).not.toBeInTheDocument()
    })

    it('sends the template blocks and colour with a one-off confirm', async () => {
      render(
        <EventProposalCard
          {...baseProps()}
          templateName="Leg day"
          details={DETAILS}
          color="blue"
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
      await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1))
      expect(createEventMock).toHaveBeenCalledWith({
        id: CREATE_ID,
        title: 'Standup',
        startAt: EXPECTED_START,
        endAt: EXPECTED_END,
        details: DETAILS,
        color: 'blue',
      })
    })

    it('sends a null colour as-is (the template has none)', async () => {
      render(<EventProposalCard {...baseProps()} details={DETAILS} color={null} />)
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
      await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1))
      expect(createEventMock.mock.calls[0]![0]).toMatchObject({ color: null, details: DETAILS })
    })

    it('sends the template blocks and colour with a recurring confirm', async () => {
      render(
        <EventProposalCard
          {...baseProps()}
          details={DETAILS}
          color="blue"
          recurrence="weekly"
          recurrenceDays={['Mon']}
        />,
      )
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
      await waitFor(() => expect(createSeriesMock).toHaveBeenCalledTimes(1))
      const arg = createSeriesMock.mock.calls[0]![0] as Record<string, unknown>
      expect(arg).toMatchObject({ details: DETAILS, color: 'blue' })
      expect(createSeriesSchema.safeParse(arg).success).toBe(true)
    })

    it('sends neither details nor colour when the proposal has none', async () => {
      render(<EventProposalCard {...baseProps()} recurrence="daily" recurrenceCount={2} />)
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
      await waitFor(() => expect(createSeriesMock).toHaveBeenCalledTimes(1))
      const arg = createSeriesMock.mock.calls[0]![0] as Record<string, unknown>
      expect(arg).not.toHaveProperty('details')
      expect(arg).not.toHaveProperty('color')
    })
  })

  it('appends the confirmed transcript line and fires onConfirmed on success', async () => {
    const props = baseProps()
    const append = vi.fn()
    render(<EventProposalCard {...props} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() =>
      expect(append).toHaveBeenCalledWith({
        role: 'user',
        content: '[CONFIRMED] Standup — 2026-06-02 09:00–10:00',
      }),
    )
    expect(props.onConfirmed).toHaveBeenCalledWith({
      id: 'event-1',
      title: 'Standup',
      start: EXPECTED_START,
      end: EXPECTED_END,
    })
  })

  it('shows the added state and hides the action buttons after a successful confirm', async () => {
    render(<EventProposalCard {...baseProps()} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(screen.getByText(/added/i)).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /confirm/i })).not.toBeInTheDocument()
  })

  it('does not throw on success when no append prop is supplied', async () => {
    const props = baseProps()
    render(<EventProposalCard {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(props.onConfirmed).toHaveBeenCalled())
  })

  it('disables the confirm button while the create is in flight (no duplicate submit)', async () => {
    let resolveCreate!: (value: CreateEventResult) => void
    createEventMock.mockImplementation(() => new Promise((resolve) => (resolveCreate = resolve)))
    render(<EventProposalCard {...baseProps()} />)
    const confirm = screen.getByRole('button', { name: /confirm/i })
    fireEvent.click(confirm)
    await waitFor(() => expect(confirm).toBeDisabled())
    fireEvent.click(confirm)
    expect(createEventMock).toHaveBeenCalledTimes(1)
    resolveCreate({ data: { id: 'event-1', title: 'Standup' } } as CreateEventResult)
    await waitFor(() => expect(screen.getByText(/added/i)).toBeInTheDocument())
  })

  // Several proposals can sit in one thread: each icon button names its event.
  it('names Confirm and Deny for the proposed event', () => {
    render(<EventProposalCard {...baseProps()} />)
    expect(screen.getByRole('button', { name: 'Confirm: Standup' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Deny: Standup' })).toBeInTheDocument()
  })

  it('gives Confirm and Deny a 44px hit area without growing their 32px circles', () => {
    render(<EventProposalCard {...baseProps()} />)
    for (const name of ['Confirm: Standup', 'Deny: Standup']) {
      const button = screen.getByRole('button', { name })
      expect(button).toHaveClass('h-8', 'w-8', ...HIT_AREA_44_CLASS.split(' '))
    }
    // 12px apart, so the two 6px overhangs meet without overlapping.
    expect(screen.getByRole('button', { name: 'Deny: Standup' }).parentElement).toHaveClass('gap-3')
  })

  it('marks an added proposal in the accent-subtle tone and a declined one in the destructive text tone', async () => {
    const { unmount } = render(<EventProposalCard {...baseProps()} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    expect(await screen.findByText('Added')).toHaveClass(
      'bg-accent-subtle',
      'text-accent-subtle-foreground',
    )
    unmount()

    render(<EventProposalCard {...baseProps()} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    expect(screen.getByText('Declined')).toHaveClass('text-destructive-text')
  })

  it('announces a failed create as an alert', async () => {
    createEventMock.mockResolvedValue({ error: 'boom' } as CreateEventResult)
    render(<EventProposalCard {...baseProps()} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Couldn't create the event. Try again.",
    )
  })

  it.each([
    ['event', {}, createEventMock],
    ['series', { recurrence: 'weekly', recurrenceDays: ['Tue'] }, createSeriesMock],
  ] as const)(
    'says the %s may be saved when the create gets no answer, and Retry sends the same id',
    async (_, repeat, create) => {
      create.mockRejectedValueOnce(new Error('network down'))
      const append = vi.fn()
      render(<EventProposalCard {...baseProps()} {...repeat} append={append} />)
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
      expect(await screen.findByRole('alert')).toHaveTextContent(UNCONFIRMED_NOTICE)
      expect(toastErrorMock.mock.lastCall?.[0]).toBe(UNCONFIRMED_NOTICE)
      expect(append).not.toHaveBeenCalled()

      fireEvent.click(screen.getByRole('button', { name: /retry/i }))
      expect(await screen.findByText('Added')).toBeInTheDocument()
      const [first, second] = create.mock.calls.map(([input]) => (input as { id: string }).id)
      expect([first, second]).toEqual([CREATE_ID, CREATE_ID])
    },
  )

  it('does not say it was not created when a retry is refused after no answer', async () => {
    createEventMock.mockRejectedValueOnce(new Error('network down'))
    createEventMock.mockResolvedValue({ error: 'Too many requests' } as CreateEventResult)
    render(<EventProposalCard {...baseProps()} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await screen.findByRole('alert')
    for (const press of [1, 2]) {
      fireEvent.click(screen.getByRole('button', { name: /retry/i }))
      await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(press + 1))
      await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(EARLIER_TRY_REFUSED))
    }
  })

  it('shows the signed-out notice and keeps the proposal open when the session has ended', async () => {
    createEventMock.mockRejectedValue(SIGNED_OUT)
    const props = baseProps()
    const append = vi.fn()
    render(<EventProposalCard {...props} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(noticeSignedOutMock).toHaveBeenCalledExactlyOnceWith(SIGNED_OUT))
    // No "Try again": a retry signed out is refused again.
    await waitFor(() => expect(screen.getByRole('button', { name: /confirm/i })).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull()
    expect(append).not.toHaveBeenCalled()
    expect(props.onConfirmed).not.toHaveBeenCalled()
  })

  it('says the app was updated and keeps the proposal open when the tab runs an older build (cybond-specs#49)', async () => {
    // A deploy since this tab loaded: the server no longer knows the action id.
    createSeriesMock.mockRejectedValue(new UnrecognizedActionError('Server Action not found'))
    const props = baseProps()
    const append = vi.fn()
    render(
      <EventProposalCard
        {...props}
        recurrence="weekly"
        recurrenceDays={['Tue']}
        recurrenceCount={4}
        append={append}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledOnce())
    expect(toastErrorMock.mock.calls[0]?.[0]).toBe(STALE_BUILD_NOTICE)
    // No "Couldn't create the event. Try again.": a retry in this tab fails again.
    await waitFor(() => expect(screen.getByRole('button', { name: /confirm/i })).toBeEnabled())
    expect(screen.queryByRole('alert')).toBeNull()
    expect(screen.queryByRole('button', { name: /retry/i })).toBeNull()
    expect(append).not.toHaveBeenCalled()
    expect(props.onConfirmed).not.toHaveBeenCalled()
  })

  it('has no axe violations while pending, while denying and once added', async () => {
    render(
      <main>
        <EventProposalCard {...baseProps()} templateName="Leg day" />
      </main>,
    )
    expect(screen.getByText('From template: Leg day')).toBeInTheDocument()
    expect(await axe(document.body)).toHaveNoViolations()
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    expect(await axe(document.body)).toHaveNoViolations()
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await screen.findByText('Added')
    expect(await axe(document.body)).toHaveNoViolations()
  })

  it('enters the error state with a Retry button when the create fails', async () => {
    createEventMock.mockResolvedValue({ error: 'boom' } as CreateEventResult)
    const props = baseProps()
    render(<EventProposalCard {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument())
    expect(props.onConfirmed).not.toHaveBeenCalled()
  })

  it('enters the error state with a Retry button when a series create fails', async () => {
    createSeriesMock.mockResolvedValue({ error: 'boom' } as CreateSeriesResult)
    const props = baseProps()
    render(<EventProposalCard {...props} recurrence="daily" recurrenceCount={4} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(screen.getByRole('button', { name: /retry/i })).toBeInTheDocument())
    expect(props.onConfirmed).not.toHaveBeenCalled()
  })

  it('retries a failed create and succeeds', async () => {
    createEventMock.mockResolvedValueOnce({ error: 'boom' } as CreateEventResult)
    createEventMock.mockResolvedValueOnce({
      data: { id: 'event-1', title: 'Standup' },
    } as CreateEventResult)
    const props = baseProps()
    render(<EventProposalCard {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    const retry = await screen.findByRole('button', { name: /retry/i })
    fireEvent.click(retry)
    await waitFor(() => expect(screen.getByText(/added/i)).toBeInTheDocument())
    expect(props.onConfirmed).toHaveBeenCalledTimes(1)
  })

  it('reveals the reason input when the deny button is clicked', () => {
    render(<EventProposalCard {...baseProps()} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    expect(screen.getByPlaceholderText(/why not/i)).toBeInTheDocument()
  })

  it('cancel hides the reason input without denying', () => {
    const props = baseProps()
    render(<EventProposalCard {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }))
    expect(screen.queryByPlaceholderText(/why not/i)).not.toBeInTheDocument()
    expect(props.onDenied).not.toHaveBeenCalled()
  })

  it('sends a reasoned denial: appends [DENY], the proposal and the reason, fires onDenied', () => {
    const props = baseProps()
    const append = vi.fn()
    render(<EventProposalCard {...props} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.change(screen.getByPlaceholderText(/why not/i), {
      target: { value: 'wrong slot' },
    })
    fireEvent.click(screen.getByRole('button', { name: /send/i }))
    expect(append).toHaveBeenCalledWith({
      role: 'user',
      content: '[DENY] Standup — 2026-06-02 09:00–10:00 reason: wrong slot',
      reason: 'wrong slot',
    })
    expect(props.onDenied).toHaveBeenCalledWith('wrong slot')
    expect(screen.getByText(/declined/i)).toBeInTheDocument()
  })

  it('names the declined proposal when no reason is given (cybond-specs#52)', () => {
    const props = baseProps()
    const append = vi.fn()
    render(<EventProposalCard {...props} append={append} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.click(screen.getByRole('button', { name: /send/i }))
    expect(append).toHaveBeenCalledWith({
      role: 'user',
      content: '[DENY] Standup — 2026-06-02 09:00–10:00',
      reason: '',
    })
    expect(props.onDenied).toHaveBeenCalledWith('')
  })

  it('notes a declined series in the denial line', () => {
    const append = vi.fn()
    render(<EventProposalCard {...baseProps()} recurrence="daily" append={append} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.click(screen.getByRole('button', { name: /send/i }))
    expect(append).toHaveBeenCalledWith({
      role: 'user',
      content: '[DENY] Standup — 2026-06-02 09:00–10:00 (recurring)',
      reason: '',
    })
  })

  it('does not throw denying without an append prop', () => {
    const props = baseProps()
    render(<EventProposalCard {...props} />)
    fireEvent.click(screen.getByRole('button', { name: /deny/i }))
    fireEvent.click(screen.getByRole('button', { name: /send/i }))
    expect(props.onDenied).toHaveBeenCalledWith('')
  })

  describe('fixed-event overlap warning (cybond-specs#9)', () => {
    const fixedWork: DayEvent = {
      id: 'wk',
      title: 'Work shift',
      start: new Date(2026, 5, 2, 9, 30).toISOString(),
      end: new Date(2026, 5, 2, 17, 0).toISOString(),
      fixed: true,
      allDay: false,
    }

    function ready(events: readonly DayEvent[]) {
      return { status: 'ready', events } as const
    }

    it('shows no warning without an overlap', () => {
      render(
        <EventProposalCard
          {...baseProps()}
          dayLookup={ready([
            { ...fixedWork, start: new Date(2026, 5, 2, 10, 0).toISOString() },
            { ...fixedWork, id: 'x', title: 'Flexible', fixed: false },
          ])}
        />,
      )
      expect(screen.queryByRole('button', { name: /add anyway/i })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'Confirm: Standup' })).toBeInTheDocument()
      expect(screen.getByTestId('fixed-warning')).toHaveTextContent('')
    })

    it('hides the confirm button behind a "Checking your day…" status while loading', () => {
      render(<EventProposalCard {...baseProps()} dayLookup={{ status: 'loading' }} />)
      expect(screen.queryByRole('button', { name: 'Confirm: Standup' })).not.toBeInTheDocument()
      const checking = screen.getByText('Checking your day…')
      // The card's one always-mounted status region, not a region of its own.
      expect(checking.closest('[role="status"]')).toBe(screen.getByTestId('fixed-warning'))
      expect(screen.getAllByRole('status')).toHaveLength(1)
      expect(checking.closest('button')).toBeNull()
      expect(screen.getByRole('button', { name: 'Deny: Standup' })).toBeInTheDocument()
    })

    it('mounts the status region empty and only then inserts "Checking your day…", so it is announced', () => {
      // A live region mounted with its text already in it is not announced: the
      // text must arrive as a later insertion INTO the mounted region.
      const host = document.createElement('div')
      document.body.appendChild(host)
      const records: MutationRecord[] = []
      const observer = new MutationObserver((list) => records.push(...list))
      observer.observe(host, { childList: true, subtree: true })
      render(<EventProposalCard {...baseProps()} dayLookup={{ status: 'loading' }} />, {
        container: host,
      })
      records.push(...observer.takeRecords())
      observer.disconnect()
      const region = screen.getByTestId('fixed-warning')
      expect(region).toHaveTextContent('Checking your day…')
      const insertedIntoRegion = records.some(
        (r) =>
          r.target === region &&
          [...r.addedNodes].some((n) => n.textContent === 'Checking your day…'),
      )
      expect(insertedIntoRegion).toBe(true)
      host.remove()
    })

    it('replaces "Checking your day…" with the warning in the same region', () => {
      const { rerender } = render(
        <EventProposalCard {...baseProps()} dayLookup={{ status: 'loading' }} />,
      )
      const region = screen.getByTestId('fixed-warning')
      rerender(<EventProposalCard {...baseProps()} dayLookup={ready([fixedWork])} />)
      expect(screen.getByTestId('fixed-warning')).toBe(region)
      expect(region).toHaveTextContent('This overlaps a fixed event: Work shift.')
      expect(region).not.toHaveTextContent('Checking your day…')
    })

    it('clears "Checking your day…" once the day is ready with no overlap', () => {
      const { rerender } = render(
        <EventProposalCard {...baseProps()} dayLookup={{ status: 'loading' }} />,
      )
      rerender(<EventProposalCard {...baseProps()} dayLookup={ready([])} />)
      expect(screen.getByTestId('fixed-warning')).toHaveTextContent('')
      expect(screen.getByRole('button', { name: 'Confirm: Standup' })).toBeInTheDocument()
    })

    it('spaces the status row as separate gap-2 and mt-3 classes only while it has text', () => {
      const { rerender } = render(<EventProposalCard {...baseProps()} />)
      const row = screen.getByTestId('fixed-warning').parentElement!
      expect([...row.classList]).toContain('gap-2')
      expect([...row.classList]).not.toContain('mt-3')
      rerender(<EventProposalCard {...baseProps()} dayLookup={ready([fixedWork])} />)
      expect([...row.classList]).toEqual(expect.arrayContaining(['gap-2', 'mt-3']))
      expect(row.className).not.toMatch(/gap-2mt-3/)
    })

    it('shows the confirm button and no warning when the day lookup fails', () => {
      render(<EventProposalCard {...baseProps()} dayLookup={{ status: 'failed' }} />)
      expect(screen.getByRole('button', { name: 'Confirm: Standup' })).toBeInTheDocument()
      expect(screen.queryByText('Checking your day…')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /add anyway/i })).not.toBeInTheDocument()
    })

    it('warns, naming the fixed event, and hides the confirm button', () => {
      render(<EventProposalCard {...baseProps()} dayLookup={ready([fixedWork])} />)
      expect(screen.getByTestId('fixed-warning')).toHaveTextContent(
        'This overlaps a fixed event: Work shift.',
      )
      expect(screen.getByRole('button', { name: /add anyway/i })).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Confirm: Standup' })).not.toBeInTheDocument()
      expect(createEventMock).not.toHaveBeenCalled()
    })

    it('names every overlapped fixed event', () => {
      render(
        <EventProposalCard
          {...baseProps()}
          dayLookup={ready([fixedWork, { ...fixedWork, id: 'cl', title: 'Class' }])}
        />,
      )
      expect(screen.getByTestId('fixed-warning')).toHaveTextContent(
        'This overlaps fixed events: Work shift, Class.',
      )
    })

    it('keeps the warning region mounted as a status region before the warning arrives', () => {
      const { rerender } = render(
        <EventProposalCard {...baseProps()} dayLookup={{ status: 'loading' }} />,
      )
      const region = screen.getByTestId('fixed-warning')
      expect(region).toHaveAttribute('role', 'status')
      expect(region).not.toHaveTextContent('Work shift')
      rerender(<EventProposalCard {...baseProps()} dayLookup={ready([fixedWork])} />)
      expect(screen.getByTestId('fixed-warning')).toBe(region)
      expect(region).toHaveTextContent('Work shift')
    })

    it('warns about an overnight fixed event from the previous evening', () => {
      const overnight: DayEvent = {
        ...fixedWork,
        title: 'Night shift',
        start: new Date(2026, 5, 1, 22, 0).toISOString(),
        end: new Date(2026, 5, 2, 9, 30).toISOString(),
      }
      render(<EventProposalCard {...baseProps()} dayLookup={ready([overnight])} />)
      expect(screen.getByTestId('fixed-warning')).toHaveTextContent('Night shift')
    })

    // Intended: focus is never moved when the warning arrives. While loading, ✗
    // Deny is the only control a keyboard user can be on, and it stays mounted,
    // so no focus is lost; yanking it to "Add anyway" would turn an Enter meant
    // for Deny into adding the event. The warning is announced by the status
    // region, and "Add anyway" is the next Tab stop after Deny.
    it('keeps focus on ✗ Deny when the warning arrives while Deny was focused during loading', () => {
      const { rerender } = render(
        <EventProposalCard {...baseProps()} dayLookup={{ status: 'loading' }} />,
      )
      const deny = screen.getByRole('button', { name: 'Deny: Standup' })
      deny.focus()
      rerender(<EventProposalCard {...baseProps()} dayLookup={ready([fixedWork])} />)
      expect(deny).toHaveFocus()
      expect(screen.getByRole('button', { name: /add anyway/i })).not.toHaveFocus()
      // "Add anyway" follows Deny in document (Tab) order.
      const addAnyway = screen.getByRole('button', { name: /add anyway/i })
      expect(
        deny.compareDocumentPosition(addAnyway) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy()
    })

    it('leaves focus alone when it is elsewhere as the warning appears', () => {
      const { rerender } = render(
        <>
          <button>elsewhere</button>
          <EventProposalCard {...baseProps()} dayLookup={{ status: 'loading' }} />
        </>,
      )
      screen.getByRole('button', { name: 'elsewhere' }).focus()
      rerender(
        <>
          <button>elsewhere</button>
          <EventProposalCard {...baseProps()} dayLookup={ready([fixedWork])} />
        </>,
      )
      expect(screen.getByRole('button', { name: 'elsewhere' })).toHaveFocus()
    })

    it('keeps the deny button available while warning', () => {
      render(<EventProposalCard {...baseProps()} dayLookup={ready([fixedWork])} />)
      expect(screen.getByRole('button', { name: 'Deny: Standup' })).toBeInTheDocument()
    })

    it('"Add anyway" dismisses the warning and brings back a focused confirm button', async () => {
      render(<EventProposalCard {...baseProps()} dayLookup={ready([fixedWork])} />)
      fireEvent.click(screen.getByRole('button', { name: /add anyway/i }))
      expect(screen.queryByRole('button', { name: /add anyway/i })).not.toBeInTheDocument()
      expect(screen.getByTestId('fixed-warning')).toHaveTextContent('')
      const confirm = screen.getByRole('button', { name: 'Confirm: Standup' })
      expect(confirm).toHaveFocus()
      fireEvent.click(confirm)
      await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1))
    })

    it('checks the anchor day for a recurring proposal', () => {
      render(
        <EventProposalCard
          {...baseProps()}
          dayLookup={ready([fixedWork])}
          recurrence="weekly"
          recurrenceDays={['Tue']}
        />,
      )
      expect(screen.getByRole('button', { name: /add anyway/i })).toBeInTheDocument()
    })
  })
})

// #379: a recurring proposal stores its slot's wall-clock length (#294 rule).
describe('EventProposalCard — series length on a DST night (#379)', () => {
  const ORIGINAL_TZ = process.env['TZ']

  beforeEach(() => {
    process.env['TZ'] = 'America/New_York'
    createSeriesMock.mockReset()
    createSeriesMock.mockResolvedValue({
      data: { id: 'series-1', title: 'Standup' },
    } as CreateSeriesResult)
  })

  afterEach(() => {
    process.env['TZ'] = 'America/New_York'
  })

  afterAll(() => {
    if (ORIGINAL_TZ === undefined) delete process.env['TZ']
    else process.env['TZ'] = ORIGINAL_TZ
  })

  async function storedDuration(date: string, start: string, end: string): Promise<unknown> {
    render(
      <EventProposalCard
        {...baseProps()}
        date={date}
        start={start}
        end={end}
        dayRange={localDayRange(date)}
        recurrence="daily"
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(createSeriesMock).toHaveBeenCalled())
    return (createSeriesMock.mock.calls[0]![0] as { durationMin: unknown }).durationMin
  }

  async function capturedSeries(
    date: string,
    start: string,
    end: string,
    recurrence: 'daily' | 'weekly' | 'monthly',
  ): Promise<Record<string, unknown>> {
    render(
      <EventProposalCard
        {...baseProps()}
        date={date}
        start={start}
        end={end}
        dayRange={localDayRange(date)}
        recurrence={recurrence}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
    await waitFor(() => expect(createSeriesMock).toHaveBeenCalled())
    return createSeriesMock.mock.calls[0]![0] as unknown as Record<string, unknown>
  }

  it('stores 60 for 01:00-02:00 on a fall-back night, not the 120 real minutes', async () => {
    expect(await storedDuration('2026-11-01', '01:00', '02:00')).toBe(60)
  })

  it('stores 120 for 01:00-03:00 across a spring-forward, not the 60 real minutes', async () => {
    expect(await storedDuration('2026-03-08', '01:00', '03:00')).toBe(120)
  })

  // #628: a time typed in the skipped hour anchors where generation puts it.
  it("anchors a 02:30 daily series on the spring-forward day at generation's 03:00 EDT (#628)", async () => {
    const arg = await capturedSeries('2026-03-08', '02:30', '03:00', 'daily')
    expect(arg.startMinutes).toBe(150)
    expect(arg.anchorStartAt).toBe('2026-03-08T07:00:00.000Z')
  })

  it.each([
    ['02:30', '03:00', 30],
    ['02:30', '04:00', 90],
    ['01:30', '02:30', 60],
  ])('stores the typed length for %s-%s across the gap: %i (#628)', async (start, end, minutes) => {
    const arg = await capturedSeries('2026-03-08', start!, end!, 'daily')
    expect(arg.durationMin).toBe(minutes)
    expect(createSeriesSchema.safeParse(arg).success).toBe(true)
  })

  it('generates the first day for a gap-typed daily series (#628)', async () => {
    const arg = await capturedSeries('2026-03-08', '02:30', '03:00', 'daily')
    const anchor = new Date(arg.anchorStartAt as string)
    const seeds = generateSeriesSeeds({
      series: {
        title: 'T',
        description: null,
        location: null,
        color: null,
        visibility: 'private',
        locationVisible: false,
        descriptionVisible: false,
        tracked: false,
        weeklyTarget: null,
        fixed: false,
        remindMinutesBefore: null,
        details: [],
        freq: 'daily',
        weekdays: null,
        dayOfMonth: null,
        nthOrdinal: null,
        nthWeekday: null,
        month: null,
        startMinutes: arg.startMinutes as number,
        durationMin: arg.durationMin as number,
        timeZone: arg.timeZone as string,
        until: null,
        generatedThrough: new Date(anchor.getTime() - 60_000),
        slots: [],
        dayVariants: [],
      },
      window: {
        from: new Date(anchor.getTime() - 86_400_000),
        to: new Date(anchor.getTime() + 3 * 86_400_000),
      },
    })
    expect(seeds[0]!.startAt.toISOString()).toBe('2026-03-08T07:00:00.000Z')
  })

  // The tool refuses these in the viewer zone the server knows (the tz cookie);
  // a browser in another zone still never sends a create that fails every time.
  describe('a one-off time the spring change skips (2027-03-14 in New York)', () => {
    beforeEach(() => void vi.useFakeTimers({ toFake: ['Date'], now: new Date(2027, 2, 1, 12) }))
    afterEach(() => void vi.useRealTimers())

    function renderSkipped(start: string, end: string) {
      const props = { ...baseProps(), date: '2027-03-14', dayRange: localDayRange('2027-03-14') }
      render(<EventProposalCard {...props} start={start} end={end} />)
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
      return props
    }

    beforeEach(() => {
      createEventMock.mockReset()
      createEventMock.mockResolvedValue({
        data: { id: 'event-1', title: 'Standup' },
      } as CreateEventResult)
    })

    it('says the start does not exist, creates nothing and offers no Confirm or Retry', async () => {
      const props = renderSkipped('02:30', '03:30')
      expect(await screen.findByRole('alert')).toHaveTextContent(
        "2:30 AM doesn't exist on Sun, Mar 14 because the clocks change that night. " +
          'Deny this and ask Cy for another time.',
      )
      expect(createEventMock).not.toHaveBeenCalled()
      expect(props.onConfirmed).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: /confirm/i })).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: /retry/i })).not.toBeInTheDocument()
      expect(screen.getByRole('button', { name: /deny/i })).toBeInTheDocument()
    })

    it('moves focus to Deny when Confirm goes away', async () => {
      renderSkipped('02:30', '03:30')
      await screen.findByRole('alert')
      expect(screen.getByRole('button', { name: /deny/i })).toHaveFocus()
    })

    it('has no axe violations once the skipped time is said', async () => {
      const props = { ...baseProps(), date: '2027-03-14', dayRange: localDayRange('2027-03-14') }
      render(
        <main>
          <EventProposalCard {...props} start="02:30" end="03:30" />
        </main>,
      )
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
      await screen.findByRole('alert')
      expect(await axe(document.body)).toHaveNoViolations()
    })

    it('names an end in the skipped hour', async () => {
      renderSkipped('01:30', '02:30')
      expect(await screen.findByRole('alert')).toHaveTextContent(/^2:30 AM doesn't exist/)
      expect(createEventMock).not.toHaveBeenCalled()
    })

    it('still creates a one-off either side of the gap', async () => {
      renderSkipped('01:00', '03:00')
      await waitFor(() => expect(createEventMock).toHaveBeenCalledTimes(1))
    })
  })

  describe.each(['UTC', 'America/New_York'])('a one-off ending at midnight (%s)', (zone) => {
    // The outer describe restores the original zone after every test.
    beforeEach(() => {
      process.env['TZ'] = zone
      createEventMock.mockReset()
      createEventMock.mockResolvedValue({
        data: { id: 'event-1', title: 'Standup' },
      } as CreateEventResult)
    })
    afterEach(() => {
      process.env['TZ'] = 'America/New_York'
    })

    it('creates 23:00 to 24:00, ending at the next midnight', async () => {
      render(<EventProposalCard {...baseProps()} start="23:00" end="24:00" />)
      fireEvent.click(screen.getByRole('button', { name: /confirm/i }))
      await screen.findByText('Added')
      expect(createEventMock).toHaveBeenCalledWith(
        expect.objectContaining({
          startAt: new Date(2026, 5, 2, 23, 0).toISOString(),
          endAt: new Date(2026, 5, 3, 0, 0).toISOString(),
        }),
      )
      expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    })
  })

  describe('a gap that ends the day (Nuuk, 23:15 on Sat 2026-03-28)', () => {
    // The outer describe restores the original zone after every test.
    beforeEach(() => {
      process.env['TZ'] = 'America/Nuuk'
    })
    afterEach(() => {
      process.env['TZ'] = 'America/New_York'
    })

    it('a weekly series without days repeats on the typed Saturday (#628)', async () => {
      const arg = await capturedSeries('2026-03-28', '23:15', '23:45', 'weekly')
      expect(arg.weekdays).toEqual([6])
      expect(createSeriesSchema.safeParse(arg).success).toBe(true)
    })

    it('a monthly series repeats on the typed 28th (#628)', async () => {
      const arg = await capturedSeries('2026-03-28', '23:15', '23:45', 'monthly')
      expect(arg.dayOfMonth).toBe(28)
    })
  })
})

describe('EventProposalCard: one answer at a time, and where focus goes', () => {
  const button = (name: string) => screen.getByRole('button', { name })
  let settle: (result: CreateEventResult) => void

  /** Focuses, then presses, as a keyboard does. */
  function press(name: string): void {
    button(name).focus()
    fireEvent.click(button(name))
  }

  /** A browser takes focus from a button that is disabled under it; happy-dom leaves it there. */
  function loseFocusAsBrowsersDo(): void {
    expect(document.activeElement).toBeDisabled()
    // happy-dom ignores blur() on a disabled button, so focus leaves by way of another one.
    const other = document.body.appendChild(document.createElement('button'))
    other.focus()
    other.remove()
    expect(document.activeElement).toBe(document.body)
  }

  beforeEach(() => {
    createEventMock.mockReset()
    createEventMock.mockImplementation(() => new Promise((resolve) => (settle = resolve)))
    noticeSignedOutMock.mockReset()
    noticeSignedOutMock.mockReturnValue(false)
  })

  const ADDED = { data: { id: 'event-1', title: 'Standup' } } as CreateEventResult
  const FAILED = { error: 'Nope' } as unknown as CreateEventResult

  it('takes no Send, Cancel or Enter while the event is being created', async () => {
    const append = vi.fn()
    const props = baseProps()
    render(<EventProposalCard {...props} append={append} />)
    press('Deny: Standup')
    press('Confirm: Standup')

    expect(button('Send')).toBeDisabled()
    expect(button('Cancel')).toBeDisabled()
    fireEvent.click(button('Send'))
    fireEvent.click(button('Cancel'))
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })
    expect(append).not.toHaveBeenCalled()

    await act(async () => settle(ADDED))
    expect(append).toHaveBeenCalledExactlyOnceWith({
      role: 'user',
      content: '[CONFIRMED] Standup — 2026-06-02 09:00–10:00',
    })
    expect(props.onDenied).not.toHaveBeenCalled()
  })

  it('names the reason field', () => {
    render(<EventProposalCard {...baseProps()} />)
    press('Deny: Standup')
    expect(screen.getByRole('textbox')).toHaveAttribute('aria-label', 'Why not? (optional)')
  })

  it('moves focus to "Added", with no outline to see', async () => {
    render(<EventProposalCard {...baseProps()} />)
    press('Confirm: Standup')
    loseFocusAsBrowsersDo()
    await act(async () => settle(ADDED))
    expect(document.activeElement).toHaveTextContent(/^Added$/)
    expect(document.activeElement).toHaveAttribute('tabindex', '-1')
    expect(document.activeElement).toHaveClass('outline-none')
  })

  it('keeps focus on Deny, then moves it to "Declined" after Send', () => {
    render(<EventProposalCard {...baseProps()} />)
    press('Deny: Standup')
    expect(screen.getByRole('textbox')).toHaveFocus()
    press('Send')
    expect(document.activeElement).toHaveTextContent(/^Declined$/)
    expect(document.activeElement).toHaveAttribute('tabindex', '-1')
  })

  it('gives focus back to Deny after Cancel', () => {
    render(<EventProposalCard {...baseProps()} />)
    press('Deny: Standup')
    press('Cancel')
    expect(button('Deny: Standup')).toHaveFocus()
  })

  it('moves focus to the failure, and again when a Retry fails too', async () => {
    render(<EventProposalCard {...baseProps()} />)
    press('Confirm: Standup')
    loseFocusAsBrowsersDo()
    await act(async () => settle(FAILED))
    expect(screen.getByRole('alert')).toHaveFocus()
    expect(screen.getByRole('alert')).toHaveClass('outline-none')
    press('Retry')
    loseFocusAsBrowsersDo()
    await act(async () => settle(FAILED))
    expect(screen.getByRole('alert')).toHaveFocus()
  })

  it('gives focus back to Confirm when a notice leaves the card open', async () => {
    let fail: (error: Error) => void = () => {}
    createEventMock.mockImplementation(() => new Promise((_, reject) => (fail = reject)))
    noticeSignedOutMock.mockReturnValue(true)
    render(<EventProposalCard {...baseProps()} />)
    press('Confirm: Standup')
    loseFocusAsBrowsersDo()
    await act(async () => fail(SIGNED_OUT))
    expect(button('Confirm: Standup')).toHaveFocus()
  })

  it('leaves focus alone when it was outside the card', async () => {
    render(
      <>
        <button>Elsewhere</button>
        <EventProposalCard {...baseProps()} />
      </>,
    )
    button('Elsewhere').focus()
    fireEvent.click(button('Confirm: Standup'))
    await act(async () => settle(ADDED))
    expect(button('Elsewhere')).toHaveFocus()
  })

  it('takes no focus when nothing had it', async () => {
    render(<EventProposalCard {...baseProps()} />)
    fireEvent.click(button('Confirm: Standup'))
    await act(async () => settle(ADDED))
    expect(screen.getByText('Added')).toBeInTheDocument()
    expect(document.body).toHaveFocus()
  })

  it('does not take focus back from where the person went during the write', async () => {
    render(
      <>
        <button>Elsewhere</button>
        <EventProposalCard {...baseProps()} />
      </>,
    )
    press('Confirm: Standup')
    button('Elsewhere').focus()
    await act(async () => settle(ADDED))
    expect(button('Elsewhere')).toHaveFocus()
  })
})
