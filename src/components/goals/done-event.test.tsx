import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { axe } from 'jest-axe'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { UNCONFIRMED_NOTICE } from '@/lib/action-error-notice'
import { DoneEvent, type DoneEventProps } from './done-event'

const refreshMock = vi.hoisted(() => vi.fn())
const setDoneEventMock = vi.hoisted(() => vi.fn())
const createEventMock = vi.hoisted(() => vi.fn())

vi.mock('next/navigation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/navigation')>()),
  useRouter: () => ({ refresh: refreshMock }),
}))
vi.mock('@/lib/client-error', () => ({ reportBoundaryError: vi.fn(), sendClientError: vi.fn() }))
vi.mock('@/server/actions/goals', () => ({
  setGoalDoneEvent: (input: unknown) => setDoneEventMock(input),
}))
vi.mock('@/server/actions/events', () => ({
  createEvent: (input: unknown) => createEventMock(input),
}))
vi.mock('@/server/actions/series', () => ({ createSeries: vi.fn() }))
vi.mock('@/server/actions/goal-links', () => ({ linkSeries: vi.fn() }))

const GOAL_ID = '11111111-1111-4111-8111-111111111111'
const RACE_ID = '22222222-2222-4222-8222-222222222222'
const TRIAL_ID = '33333333-3333-4333-8333-333333333333'
const NEW_ID = '44444444-4444-4444-8444-444444444444'
const RACE = {
  id: RACE_ID,
  title: 'Marathon',
  dateLabel: 'Apr 11, 2027',
  href: '/calendar?view=day&date=2027-04-11',
  completed: false,
}
const PROPS: DoneEventProps = {
  goalId: GOAL_ID,
  archived: false,
  eventTitle: 'Run a marathon',
  targetDate: '2027-04-11',
  targetDateLabel: 'Apr 11, 2027',
  event: null,
  options: [
    { id: RACE_ID, title: 'Marathon', dateLabel: 'Apr 11, 2027' },
    { id: TRIAL_ID, title: 'Time trial', dateLabel: 'Mar 7, 2027' },
  ],
}

function section(): ReturnType<typeof within> {
  return within(screen.getByRole('region', { name: 'Done event' }))
}

beforeEach(() => {
  refreshMock.mockReset()
  setDoneEventMock.mockReset()
  createEventMock.mockReset()
  setDoneEventMock.mockResolvedValue({ data: { goalId: GOAL_ID, eventId: RACE_ID } })
  createEventMock.mockResolvedValue({ data: { id: NEW_ID } })
})

describe('DoneEvent', () => {
  it('shows the linked event with its date, its state and a link to its day', () => {
    render(<DoneEvent {...PROPS} event={RACE} />)
    expect(section().getByRole('link', { name: 'Marathon' })).toHaveAttribute(
      'href',
      '/calendar?view=day&date=2027-04-11',
    )
    expect(section().getByText('Apr 11, 2027 · Not completed yet')).toBeInTheDocument()
    // The linked event is not offered again, and there is nothing to create.
    expect(
      within(section().getByLabelText('Event'))
        .getAllByRole('option')
        .map((o) => o.textContent),
    ).toEqual(['Choose an event', 'Time trial (Mar 7, 2027)'])
    expect(section().queryByRole('button', { name: /^Add “/ })).not.toBeInTheDocument()
  })

  it('says so once the event is completed, and when it has no date', () => {
    const { rerender } = render(<DoneEvent {...PROPS} event={{ ...RACE, completed: true }} />)
    expect(section().getByText('Apr 11, 2027 · Completed')).toBeInTheDocument()
    rerender(<DoneEvent {...PROPS} event={{ ...RACE, dateLabel: null }} />)
    expect(section().getByText('Not completed yet')).toBeInTheDocument()
  })

  it('explains an empty state and sets a picked event of the owner’s', async () => {
    const user = userEvent.setup()
    render(<DoneEvent {...PROPS} />)
    expect(section().getByText(/^No done event yet\./)).toBeInTheDocument()
    await user.click(section().getByRole('button', { name: 'Set as done event' }))
    expect(section().getByRole('alert')).toHaveTextContent('Choose an event')
    expect(setDoneEventMock).not.toHaveBeenCalled()

    await user.selectOptions(section().getByLabelText('Event'), TRIAL_ID)
    await user.click(section().getByRole('button', { name: 'Set as done event' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
    // Only the goal and the event are named: the server takes the caller from the session.
    expect(setDoneEventMock).toHaveBeenCalledExactlyOnceWith({ goalId: GOAL_ID, eventId: TRIAL_ID })
    expect(section().getByLabelText('Event')).toHaveValue('')
  })

  it('clears the done event', async () => {
    const user = userEvent.setup()
    render(<DoneEvent {...PROPS} event={RACE} />)
    await user.click(section().getByRole('button', { name: 'Clear done event' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
    expect(setDoneEventMock).toHaveBeenCalledExactlyOnceWith({ goalId: GOAL_ID, eventId: null })
  })

  it('creates the event on the target date and links it, as the builder does', async () => {
    const user = userEvent.setup()
    render(<DoneEvent {...PROPS} options={[]} />)
    // With no one-off events there is nothing to pick from.
    expect(section().queryByLabelText('Event')).not.toBeInTheDocument()
    await user.click(
      section().getByRole('button', { name: 'Add “Run a marathon” on Apr 11, 2027' }),
    )
    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
    expect(createEventMock).toHaveBeenCalledExactlyOnceWith({
      title: 'Run a marathon',
      startAt: new Date(2027, 3, 11, 0, 0).toISOString(),
      endAt: new Date(2027, 3, 11, 23, 59).toISOString(),
      allDay: true,
      // Goals are owner-only: the event carries the goal's title, so it is never
      // left to the person's default visibility, which may be public.
      visibility: 'private',
    })
    expect(setDoneEventMock).toHaveBeenCalledExactlyOnceWith({ goalId: GOAL_ID, eventId: NEW_ID })
  })

  it('reports a refused change and a failed create without refreshing', async () => {
    const user = userEvent.setup()
    setDoneEventMock.mockResolvedValueOnce({ error: 'Pick a one-off event' })
    render(<DoneEvent {...PROPS} />)
    await user.selectOptions(section().getByLabelText('Event'), TRIAL_ID)
    await user.click(section().getByRole('button', { name: 'Set as done event' }))
    expect(await section().findByText('Pick a one-off event')).toBeInTheDocument()

    createEventMock.mockResolvedValueOnce({ error: 'nope' })
    await user.click(
      section().getByRole('button', { name: 'Add “Run a marathon” on Apr 11, 2027' }),
    )
    expect(
      await section().findByText('Could not add the event “Run a marathon”. Try again.'),
    ).toBeInTheDocument()
    expect(refreshMock).not.toHaveBeenCalled()
  })

  it('says the event may be saved when the create gets no answer', async () => {
    const user = userEvent.setup()
    createEventMock.mockRejectedValueOnce(new Error('network down'))
    render(<DoneEvent {...PROPS} />)
    await user.click(
      section().getByRole('button', { name: 'Add “Run a marathon” on Apr 11, 2027' }),
    )
    await waitFor(() => expect(section().getByRole('alert')).toHaveTextContent(UNCONFIRMED_NOTICE))
    expect(screen.queryByText(/Could not add/)).not.toBeInTheDocument()
    expect(setDoneEventMock).not.toHaveBeenCalled()
  })

  it('links the event it already created on "Try again", rather than creating a second', async () => {
    const user = userEvent.setup()
    setDoneEventMock.mockResolvedValueOnce({ error: 'Something went wrong' })
    render(<DoneEvent {...PROPS} options={[]} />)
    const add = section().getByRole('button', { name: 'Add “Run a marathon” on Apr 11, 2027' })
    await user.click(add)
    expect(
      await section().findByText(
        'Could not add the event “Run a marathon” (created, but not linked to this goal). Try again.',
      ),
    ).toBeInTheDocument()
    expect(refreshMock).not.toHaveBeenCalled()

    await user.click(add)
    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
    expect(createEventMock).toHaveBeenCalledOnce()
    expect(setDoneEventMock).toHaveBeenCalledTimes(2)
    expect(setDoneEventMock).toHaveBeenLastCalledWith({ goalId: GOAL_ID, eventId: NEW_ID })
    expect(section().getByRole('alert')).toHaveTextContent('')
  })

  it('keeps the created event to link when the retry is refused too', async () => {
    const user = userEvent.setup()
    setDoneEventMock.mockResolvedValueOnce({ error: 'Something went wrong' })
    setDoneEventMock.mockResolvedValueOnce({ error: 'Restore this goal to edit it' })
    render(<DoneEvent {...PROPS} options={[]} />)
    const add = section().getByRole('button', { name: 'Add “Run a marathon” on Apr 11, 2027' })
    await user.click(add)
    await section().findByText(/created, but not linked/)
    await user.click(add)
    expect(await section().findByText('Restore this goal to edit it')).toBeInTheDocument()
    await user.click(add)
    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
    expect(createEventMock).toHaveBeenCalledOnce()
    expect(setDoneEventMock).toHaveBeenCalledTimes(3)
    expect(setDoneEventMock).toHaveBeenLastCalledWith({ goalId: GOAL_ID, eventId: NEW_ID })
  })

  it('forgets the unlinked event once another is set or cleared, so Add makes a fresh one', async () => {
    const user = userEvent.setup()
    const FRESH_ID = '55555555-5555-4555-8555-555555555555'
    const TRIAL = { ...RACE, id: TRIAL_ID, title: 'Time trial' }
    createEventMock.mockResolvedValueOnce({ data: { id: NEW_ID } })
    createEventMock.mockResolvedValueOnce({ data: { id: FRESH_ID } })
    setDoneEventMock.mockResolvedValueOnce({ error: 'Something went wrong' })
    const { rerender } = render(<DoneEvent {...PROPS} />)
    const addName = 'Add “Run a marathon” on Apr 11, 2027'
    await user.click(section().getByRole('button', { name: addName }))
    await section().findByText(/created, but not linked/)

    await user.selectOptions(section().getByLabelText('Event'), TRIAL_ID)
    await user.click(section().getByRole('button', { name: 'Set as done event' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1))
    rerender(<DoneEvent {...PROPS} event={TRIAL} />)
    await user.click(section().getByRole('button', { name: 'Clear done event' }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(2))
    rerender(<DoneEvent {...PROPS} />)

    await user.click(section().getByRole('button', { name: addName }))
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(3))
    expect(createEventMock).toHaveBeenCalledTimes(2)
    expect(setDoneEventMock).toHaveBeenLastCalledWith({ goalId: GOAL_ID, eventId: FRESH_ID })
  })

  it('treats a retry that throws as refused: it says so and keeps the event to link', async () => {
    const user = userEvent.setup()
    setDoneEventMock.mockResolvedValueOnce({ error: 'Something went wrong' })
    setDoneEventMock.mockRejectedValueOnce(new Error('network down'))
    render(<DoneEvent {...PROPS} options={[]} />)
    const add = section().getByRole('button', { name: 'Add “Run a marathon” on Apr 11, 2027' })
    await user.click(add)
    await section().findByText(/created, but not linked/)
    await user.click(add)
    expect(
      await section().findByText('Could not update the done event. Try again.'),
    ).toBeInTheDocument()
    expect(refreshMock).not.toHaveBeenCalled()
    await user.click(add)
    await waitFor(() => expect(refreshMock).toHaveBeenCalledOnce())
    expect(createEventMock).toHaveBeenCalledOnce()
    expect(setDoneEventMock).toHaveBeenLastCalledWith({ goalId: GOAL_ID, eventId: NEW_ID })
  })

  it('is read-only on an archived goal', () => {
    render(<DoneEvent {...PROPS} archived event={RACE} />)
    expect(section().getByRole('link', { name: 'Marathon' })).toBeInTheDocument()
    expect(section().queryByRole('button')).not.toBeInTheDocument()
    expect(section().queryByLabelText('Event')).not.toBeInTheDocument()
  })

  it.each(['dark', 'light'])('has no axe violations, empty or linked (%s)', async (theme) => {
    document.documentElement.className = theme
    const { container, rerender } = render(<DoneEvent {...PROPS} />)
    expect(await axe(container)).toHaveNoViolations()
    rerender(<DoneEvent {...PROPS} event={RACE} />)
    expect(await axe(container)).toHaveNoViolations()
  })
})
