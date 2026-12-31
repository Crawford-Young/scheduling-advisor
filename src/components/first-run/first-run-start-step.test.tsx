import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { EventFormValues } from '@/components/forms/event-form-dialog'
import { EARLIER_TRY_REFUSED } from '@/components/forms/create-once'
import { STALE_BUILD_NOTICE, UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
// The error Next's client throws when the server does not know the action id.
import { UnrecognizedActionError } from 'next/dist/client/components/unrecognized-action-error'
import { FirstRunStartStep, type FirstRunStartStepProps } from './first-run-start-step'

// cybond-specs#16 step 3: one first action. Every path stamps the first run
// done before acting, and a failed stamp stops the path.

const createEventMock = vi.hoisted(() => vi.fn())
const createSeriesMock = vi.hoisted(() => vi.fn())
const connectMock = vi.hoisted(() => vi.fn())
const rethrowMock = vi.hoisted(() => vi.fn())
const toastErrorMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  unstable_rethrow: rethrowMock,
}))
vi.mock('@/lib/client-error', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/client-error')>()),
  sendClientError: vi.fn(),
}))
vi.mock('@/server/actions/events', () => ({ createEvent: createEventMock }))
vi.mock('@/server/actions/series', () => ({ createSeries: createSeriesMock }))
vi.mock('@/server/actions/google-calendar', () => ({ connectGoogleCalendar: connectMock }))
vi.mock('@/lib/ui', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ui')>()),
  toast: { error: toastErrorMock },
}))

const START = '2026-12-07T09:00:00.000Z'
const END = '2026-12-07T10:00:00.000Z'
const SERIES_VALUES: EventFormValues = {
  title: 'Read',
  startAt: START,
  endAt: END,
  visibility: 'private',
  locationVisible: false,
  descriptionVisible: false,
  tracked: true,
  recurrence: { freq: 'weekly', weekdays: [1] },
}
const EVENT_VALUES: EventFormValues = { ...SERIES_VALUES, recurrence: null }

// The dialog is its own unit; this stand-in surfaces the seed and the props
// passed through, and submits either a series or a one-off.
vi.mock('@/components/forms/event-form-dialog', () => ({
  EventFormDialog: ({
    initialValues,
    onSubmit,
    onOpenChange,
    use24h,
    defaultVisibility,
    shareDetailsByDefault,
  }: {
    readonly initialValues?: {
      readonly title?: string
      readonly tracked?: boolean
      readonly startAt?: string
      readonly recurrence?: unknown
    }
    readonly onSubmit: (values: EventFormValues) => void
    readonly onOpenChange: (open: boolean) => void
    readonly use24h?: boolean
    readonly defaultVisibility?: string
    readonly shareDetailsByDefault?: boolean
  }) => (
    <div
      role="dialog"
      aria-label="event-form"
      data-initial-title={initialValues?.title}
      data-tracked={String(initialValues?.tracked)}
      data-start={initialValues?.startAt}
      data-repeats={String(initialValues?.recurrence != null)}
      data-use24h={String(use24h)}
      data-default-visibility={defaultVisibility}
      data-share-details={String(shareDetailsByDefault)}
    >
      <button type="button" onClick={() => onSubmit(SERIES_VALUES)}>
        submit series
      </button>
      <button type="button" onClick={() => onSubmit(EVENT_VALUES)}>
        submit event
      </button>
      <button type="button" onClick={() => onOpenChange(true)}>
        stay open
      </button>
      <button type="button" onClick={() => onOpenChange(false)}>
        close
      </button>
    </div>
  ),
}))

const finishMock = vi.fn<FirstRunStartStepProps['finish']>()

const PROPS: FirstRunStartStepProps = {
  finish: finishMock,
  calendarConnected: false,
  use24h: true,
  defaultVisibility: 'friends',
  shareDetailsByDefault: true,
  hasTokens: true,
  signupDeal: null,
}

function renderStep(props: Partial<FirstRunStartStepProps> = {}) {
  const user = userEvent.setup()
  const utils = render(<FirstRunStartStep {...PROPS} {...props} />)
  return { user, ...utils }
}

async function openSuggestion(user: ReturnType<typeof userEvent.setup>, name: string) {
  await user.click(screen.getByRole('button', { name: /Add something that repeats/ }))
  await user.click(screen.getByRole('button', { name }))
  return screen.getByRole('dialog', { name: 'event-form' })
}

const openChatListener = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  finishMock.mockResolvedValue(true)
  createEventMock.mockResolvedValue({ data: { id: 'e1' } })
  createSeriesMock.mockResolvedValue({ data: { id: 's1' } })
  connectMock.mockResolvedValue(undefined)
  window.addEventListener('open-chat', openChatListener)
})

afterEach(() => {
  window.removeEventListener('open-chat', openChatListener)
})

describe('FirstRunStartStep: add a habit', () => {
  it('reveals the suggestions only after Add something that repeats is pressed', async () => {
    const { user } = renderStep()
    const toggle = screen.getByRole('button', { name: /Add something that repeats/ })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByRole('group', { name: 'Suggestions' })).not.toBeInTheDocument()
    await user.click(toggle)
    expect(toggle).toHaveAttribute('aria-expanded', 'true')
    const group = screen.getByRole('group', { name: 'Suggestions' })
    for (const name of ['Workout', 'Read', 'Walk', 'Meditate', 'Stretch', 'Something else']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument()
    }
    expect(group).toBeVisible()
    await user.click(toggle)
    expect(screen.queryByRole('group', { name: 'Suggestions' })).not.toBeInTheDocument()
  })

  it.each(['Workout', 'Read', 'Walk', 'Meditate', 'Stretch'])(
    'the %s suggestion opens a tracked new-habit dialog titled with it',
    async (name) => {
      const { user } = renderStep()
      const dialog = await openSuggestion(user, name)
      expect(dialog).toHaveAttribute('data-initial-title', name)
      expect(dialog).toHaveAttribute('data-tracked', 'true')
    },
  )

  it('Something else opens the dialog with an empty title', async () => {
    const { user } = renderStep()
    const dialog = await openSuggestion(user, 'Something else')
    expect(dialog).toHaveAttribute('data-initial-title', '')
  })

  it('passes the user’s clock and sharing defaults to the dialog', async () => {
    const { user } = renderStep()
    const dialog = await openSuggestion(user, 'Read')
    expect(dialog).toHaveAttribute('data-use24h', 'true')
    expect(dialog).toHaveAttribute('data-default-visibility', 'friends')
    expect(dialog).toHaveAttribute('data-share-details', 'true')
  })

  it('a repeating habit saves as a series, closes the dialog and finishes', async () => {
    const { user } = renderStep()
    await openSuggestion(user, 'Read')
    await user.click(screen.getByRole('button', { name: 'submit series' }))
    await waitFor(() => expect(finishMock).toHaveBeenCalledTimes(1))
    expect(createSeriesMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Read', freq: 'weekly', weekdays: [1], durationMin: 60 }),
    )
    expect(createEventMock).not.toHaveBeenCalled()
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('a one-off saves as an event and finishes', async () => {
    const { user } = renderStep()
    await openSuggestion(user, 'Read')
    await user.click(screen.getByRole('button', { name: 'submit event' }))
    await waitFor(() => expect(finishMock).toHaveBeenCalledTimes(1))
    expect(createEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Read', startAt: START, endAt: END }),
    )
    expect(createSeriesMock).not.toHaveBeenCalled()
  })

  it('a failed save keeps the dialog open, toasts and does not finish', async () => {
    createSeriesMock.mockResolvedValueOnce({ error: 'Failed to save' })
    const { user } = renderStep()
    await openSuggestion(user, 'Read')
    await user.click(screen.getByRole('button', { name: 'submit series' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not create the event. Try again.'),
    )
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    expect(finishMock).not.toHaveBeenCalled()
  })

  it.each([
    ['habit', 'submit series', createSeriesMock, 'seriesId'],
    ['one-off', 'submit event', createEventMock, 'id'],
  ])(
    'a %s save with no answer says it may be saved, and saving again sends the same id',
    async (_, submit, create) => {
      // As the server does, the second try answers with the row as it is stored.
      create.mockImplementation(async (input: { startAt: string; endAt: string }) => ({
        data: {
          fixed: false,
          weeklyTarget: null,
          details: [],
          remindMinutesBefore: null,
          // An unset field is not sent, so it keeps the default above.
          ...JSON.parse(JSON.stringify(input)),
          startAt: new Date(input.startAt),
          endAt: new Date(input.endAt),
        },
      }))
      create.mockRejectedValueOnce(new Error('network'))
      const { user } = renderStep()
      await openSuggestion(user, 'Read')
      await user.click(screen.getByRole('button', { name: submit }))
      await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
      expect(toastErrorMock.mock.calls.map(([text]) => text)).toEqual([UNCONFIRMED_NOTICE])
      expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
      expect(finishMock).not.toHaveBeenCalled()

      await user.click(screen.getByRole('button', { name: submit }))
      await waitFor(() => expect(finishMock).toHaveBeenCalledTimes(1))
      const [first, second] = create.mock.calls.map(([input]) => (input as { id: string }).id)
      expect(first).toMatch(/^[0-9a-f-]{36}$/)
      expect(second).toBe(first)
    },
  )

  it('a refusal after an unanswered try says an earlier one may be saved', async () => {
    createSeriesMock.mockRejectedValueOnce(new Error('network'))
    createSeriesMock.mockResolvedValueOnce({ error: 'Too many requests' })
    const { user } = renderStep()
    await openSuggestion(user, 'Read')
    await user.click(screen.getByRole('button', { name: 'submit series' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(1))
    await user.click(screen.getByRole('button', { name: 'submit series' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalledTimes(2))
    expect(toastErrorMock.mock.lastCall?.[0]).toBe(EARLIER_TRY_REFUSED)
    expect(finishMock).not.toHaveBeenCalled()
  })

  it('a save from an older build shows only the reload notice and keeps the dialog (cybond-specs#49)', async () => {
    createEventMock.mockRejectedValueOnce(new UnrecognizedActionError('Server Action not found'))
    const { user } = renderStep()
    await openSuggestion(user, 'Read')
    await user.click(screen.getByRole('button', { name: 'submit event' }))
    await waitFor(() => expect(toastErrorMock).toHaveBeenCalled())
    expect(toastErrorMock.mock.calls.map(([text]) => text)).toEqual([STALE_BUILD_NOTICE])
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    expect(finishMock).not.toHaveBeenCalled()
  })

  it('closing the dialog drops it without saving; staying open keeps it', async () => {
    const { user } = renderStep()
    await openSuggestion(user, 'Read')
    await user.click(screen.getByRole('button', { name: 'stay open' }))
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'close' }))
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(createSeriesMock).not.toHaveBeenCalled()
    expect(finishMock).not.toHaveBeenCalled()
  })
})

describe('FirstRunStartStep: connect Google Calendar', () => {
  it('finishes without a refresh first, then connects back to the calendar', async () => {
    const order: string[] = []
    finishMock.mockImplementationOnce(async () => {
      order.push('finish')
      return true
    })
    connectMock.mockImplementationOnce(async () => {
      order.push('connect')
    })
    const { user } = renderStep()
    await user.click(screen.getByRole('button', { name: /Connect Google Calendar/ }))
    await waitFor(() => expect(connectMock).toHaveBeenCalledWith('/calendar'))
    expect(finishMock).toHaveBeenCalledWith({ refresh: false })
    expect(order).toEqual(['finish', 'connect'])
  })

  it('hands the redirect to Next and toasts only a real failure', async () => {
    const failure = new Error('Too many requests')
    connectMock.mockRejectedValueOnce(failure)
    const { user } = renderStep()
    await user.click(screen.getByRole('button', { name: /Connect Google Calendar/ }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not connect Google Calendar. Try again.'),
    )
    expect(rethrowMock).toHaveBeenCalledWith(failure)
  })

  it('does not toast when the rejection is the redirect itself', async () => {
    const redirect = new Error('NEXT_REDIRECT')
    connectMock.mockRejectedValueOnce(redirect)
    rethrowMock.mockImplementationOnce((err: unknown) => {
      if (err === redirect) throw err
    })
    const { user } = renderStep()
    await user.click(screen.getByRole('button', { name: /Connect Google Calendar/ }))
    await waitFor(() => expect(rethrowMock).toHaveBeenCalledWith(redirect))
    expect(toastErrorMock).not.toHaveBeenCalled()
  })

  it('does not connect when finishing fails', async () => {
    finishMock.mockResolvedValueOnce(false)
    const { user } = renderStep()
    await user.click(screen.getByRole('button', { name: /Connect Google Calendar/ }))
    await waitFor(() => expect(finishMock).toHaveBeenCalledTimes(1))
    expect(connectMock).not.toHaveBeenCalled()
  })

  it('is not offered when Google Calendar is already connected', () => {
    renderStep({ calendarConnected: true })
    expect(
      screen.queryByRole('button', { name: /Connect Google Calendar/ }),
    ).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Add something that repeats/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Ask Cy to plan my week/ })).toBeInTheDocument()
  })
})

describe('FirstRunStartStep: ask Cy', () => {
  it('is offered with tokens, in place of adding a first event', () => {
    renderStep()
    expect(screen.getByRole('button', { name: /Ask Cy to plan my week/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Add your first event/ })).not.toBeInTheDocument()
  })

  it('finishes, then opens Cy with "Plan my week" in the composer', async () => {
    const { user } = renderStep()
    await user.click(screen.getByRole('button', { name: /Ask Cy to plan my week/ }))
    await waitFor(() => expect(openChatListener).toHaveBeenCalledTimes(1))
    expect(finishMock).toHaveBeenCalledWith()
    const event = openChatListener.mock.calls[0]![0] as CustomEvent<{ prefill: string }>
    expect(event.detail).toEqual({ prefill: 'Plan my week' })
  })

  it('does not open Cy when finishing fails', async () => {
    finishMock.mockResolvedValueOnce(false)
    const { user } = renderStep()
    await user.click(screen.getByRole('button', { name: /Ask Cy to plan my week/ }))
    await waitFor(() => expect(finishMock).toHaveBeenCalledTimes(1))
    expect(openChatListener).not.toHaveBeenCalled()
  })
})

describe('FirstRunStartStep: while a first action runs', () => {
  it.each([/Connect Google Calendar/, /Ask Cy to plan my week/])(
    'keeps focus on %s and takes no second press',
    async (name) => {
      let settle: (done: boolean) => void = () => undefined
      finishMock.mockReturnValue(new Promise((resolve) => (settle = resolve)))
      const { user } = renderStep()
      const button = screen.getByRole('button', { name })
      await user.click(button)
      await waitFor(() => expect(button).toHaveAttribute('aria-disabled', 'true'))
      await user.keyboard('{Enter}')
      expect(button).toHaveFocus()
      expect(finishMock).toHaveBeenCalledTimes(1)
      settle(false)
      await waitFor(() => expect(button).not.toHaveAttribute('aria-disabled'))
    },
  )
})

// A new user starts with no tokens, and Cy needs them: without any, the third
// option is adding a first event, which works on its own.
describe('FirstRunStartStep: no tokens', () => {
  async function openFirstEvent(user: ReturnType<typeof userEvent.setup>) {
    await user.click(screen.getByRole('button', { name: /Add your first event/ }))
    return screen.getByRole('dialog', { name: 'event-form' })
  }

  it('offers adding a first event in place of Ask Cy', () => {
    renderStep({ hasTokens: false })
    expect(screen.queryByRole('button', { name: /Ask Cy/ })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Add your first event/ })).toHaveTextContent(
      'Add your first eventPut something on your calendar.',
    )
    expect(screen.getByRole('button', { name: /Add something that repeats/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Connect Google Calendar/ })).toBeInTheDocument()
  })

  it('opens an untitled one-off event at the next full hour, untracked', async () => {
    const before = Date.now()
    const { user } = renderStep({ hasTokens: false })
    const dialog = await openFirstEvent(user)
    expect(dialog.getAttribute('data-initial-title') ?? '').toBe('')
    expect(dialog).toHaveAttribute('data-repeats', 'false')
    expect(dialog).not.toHaveAttribute('data-tracked', 'true')
    const start = new Date(dialog.getAttribute('data-start')!)
    expect(start.getMinutes()).toBe(0)
    expect(start.getTime()).toBeGreaterThan(before)
    expect(dialog).toHaveAttribute('data-default-visibility', 'friends')
  })

  it('saves the event, closes the dialog and finishes', async () => {
    const { user } = renderStep({ hasTokens: false })
    await openFirstEvent(user)
    await user.click(screen.getByRole('button', { name: 'submit event' }))
    await waitFor(() => expect(finishMock).toHaveBeenCalledTimes(1))
    expect(createEventMock).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Read', startAt: START, endAt: END }),
    )
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  })

  it('a failed save names the event, keeps the dialog and does not finish', async () => {
    createEventMock.mockResolvedValueOnce({ error: 'Failed to save' })
    const { user } = renderStep({ hasTokens: false })
    await openFirstEvent(user)
    await user.click(screen.getByRole('button', { name: 'submit event' }))
    await waitFor(() =>
      expect(toastErrorMock).toHaveBeenCalledWith('Could not create the event. Try again.'),
    )
    expect(screen.getByRole('dialog', { name: 'event-form' })).toBeInTheDocument()
    expect(finishMock).not.toHaveBeenCalled()
  })

  it('has no axe violations', async () => {
    const { container } = renderStep({ hasTokens: false })
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('FirstRunStartStep: the signup deal (cybond-specs#21)', () => {
  it('names the active signup deal and its tokens', () => {
    renderStep({ signupDeal: { label: 'Launch week', tokens: 50 } })
    expect(screen.getByText('Launch week: 50 free tokens for new accounts')).toBeInTheDocument()
  })

  it('shows no deal note while none is active', () => {
    renderStep({ signupDeal: null })
    expect(screen.queryByText(/free tokens/)).not.toBeInTheDocument()
  })

  it('has no axe violations with the deal shown', async () => {
    const { container } = renderStep({ signupDeal: { label: 'Launch week', tokens: 50 } })
    expect(await axe(container)).toHaveNoViolations()
  })
})

describe('FirstRunStartStep accessibility', () => {
  it('has no axe violations with the suggestions open', async () => {
    const { user, container } = renderStep()
    await user.click(screen.getByRole('button', { name: /Add something that repeats/ }))
    expect(await axe(container)).toHaveNoViolations()
  })
})
